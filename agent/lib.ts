// What the pot-agent tool does, apart from its command line, so that tests can
// run the same code with keys in memory.
//
// The agent holds secp256k1 keys that the pot's members authorized. It signs
// for the pot with them, and Tempo holds each key to its limit. It proves a
// key to the pot server as a member's device does: it signs the sign-in hash
// of a challenge, never bytes that the server chose.

import { Mppx, tempo } from 'mppx/client'
import { BaseError, getAddress, isAddress, keccak256, parseUnits, stringToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Account, Actions, createClient } from 'viem/tempo'
import { decimals } from '../shared/money'
import { chains, type Network } from '../shared/network'
import { signInHash } from '../shared/signin'
import type { Address, Pot } from '../shared/types'

type Hex = `0x${string}`

/** The pot server, and the fetch that reaches it. Tests pass one that calls the app in-process. */
export type Server = { url: string; fetch?: typeof fetch }

/** The pot as the server names it to an agent. */
export type PotRef = { id: string; name: string; address: Address; network: Network }

/** What the agent holds for one pot. The tool keeps it in a file that only its user can read. */
export type Wallet = {
  server: string
  // A wallet made before pots had a network has none: its pot is on testnet.
  pot: Omit<PotRef, 'network'> & { network?: Network }
  agentId: string
  // The currency of the budget, which pays every fee too.
  token: Address
  key: Hex
  // One-time keys the agent asked for. A key stays here after it is used up or turned down.
  boosts: { key: Hex; address: Address; proposalId?: string }[]
}

/**
 * A failure that the agent can act on. `limit` means a key has too little left: ask the pot.
 * `server` means the pot server refused, and `message` says why in its words.
 */
export class AgentError extends Error {
  constructor(
    message: string,
    public code: 'limit' | 'server' | 'refused',
    public detail: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

export type Status = {
  status: 'asked' | 'active' | 'revoked' | 'refused'
  pot: PotRef
  name: string
  token: Address
  amount: string
  period: number
  expiry: number
  remaining: string | null
  periodEnd: number | null
  boosts: {
    key: Address
    amount: string
    status: string
    remaining: string | null
    expiry: number
  }[]
  asks: { id: string; key: Address; amount: string; reason: string; status: string }[]
}

/** The network of a wallet's pot. Every pot was on testnet before pots had a network. */
export const networkOf = (wallet: Pick<Wallet, 'pot'>): Network => wallet.pot.network ?? 'testnet'

/** The chain id that the agent signs with for a wallet's pot. */
export const chainIdOf = (wallet: Pick<Wallet, 'pot'>) => chains[networkOf(wallet)].id

/**
 * The client of a wallet's pot, on its network. viem/tempo picks mainnet unless `testnet` is
 * set. The flag, not a chain object, keeps the agent's own copy of viem in charge of the chain.
 */
export const clientOf = (wallet: Pick<Wallet, 'pot' | 'token'>) =>
  createClient({ feeToken: wallet.token, testnet: networkOf(wallet) === 'testnet' })

async function call<T>(server: Server, path: string, body?: unknown): Promise<T> {
  const response = await (server.fetch ?? fetch)(`${server.url}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = (await response.json().catch(() => ({}))) as { error?: string }
  if (!response.ok)
    throw new AgentError(json.error ?? `The pot server answered ${response.status}.`, 'server', {
      status: response.status,
    })
  return json as T
}

/** A proof of a key for one request: its signature of the sign-in hash of a fresh challenge. */
async function proof(server: Server, privateKey: Hex) {
  const account = privateKeyToAccount(privateKey)
  const { challenge } = await call<{ challenge: string }>(server, '/challenge', {
    address: account.address,
  })
  return {
    key: account.address,
    challenge,
    signature: await account.sign({ hash: signInHash(challenge) }),
  }
}

/** The server and the code of a pairing link: `https://<host>/agents/pair/<code>`. */
export function parseLink(link: string) {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    throw new AgentError('This is not a pairing link.', 'refused')
  }
  const code = url.pathname.match(/^\/agents\/pair\/([a-z0-9]+)\/?$/)?.[1]
  if (!code) throw new AgentError('This is not a pairing link.', 'refused')
  return { server: url.origin, code }
}

/** Answers a pairing link with a key. The members' numbers become a request to approve. */
export function pair(server: Server, code: string, privateKey: Hex, name?: string) {
  return proof(server, privateKey).then((signed) =>
    call<{
      pot: PotRef
      agent: { id: string; status: string }
      proposal: {
        id: string
        kind: 'budget'
        detail: { agent: string; token: Address; amount: string; period: number; expiry: number }
      }
    }>(server, '/agents/pair', { code, ...(name ? { name } : {}), ...signed }),
  )
}

/** What the agent can spend now, its live boosts and its asks, as the server reads them. */
export async function status(server: Server, privateKey: Hex) {
  return call<Status>(server, '/agents/status', await proof(server, privateKey))
}

/** Asks the pot for `amount` once, for a fresh key. Returns the id of the request. */
export async function ask(
  server: Server,
  privateKey: Hex,
  amount: string,
  reason: string,
  boostKey: Address,
) {
  return call<{ id: string; boost: { id: string; key: Address; amount: string; expiry: number } }>(
    server,
    '/agents/ask',
    { amount, reason, boostKey, ...(await proof(server, privateKey)) },
  )
}

/** The pot as anyone with its link sees it. The agent waits on it for the members. */
export const potView = (server: Server, potId: string) => call<Pot>(server, `/pots/${potId}`)

/** Whether an error is Tempo's refusal of a key that has too little left. */
const overLimit = (error: unknown) =>
  (error instanceof BaseError &&
    error.walk((e) => (e as Error).name === 'AccessKeySpendingLimitExceededError') !== null) ||
  /SpendingLimitExceeded|exceeded its spending limit/.test(String(error))

/** A key of the wallet with what it has left on Tempo, budget key first. */
async function keysOf(wallet: Wallet) {
  const client = clientOf(wallet)
  const all = [
    { privateKey: wallet.key, boost: false },
    ...wallet.boosts.map((b) => ({ privateKey: b.key, boost: true })),
  ]
  return Promise.all(
    all.map(async (k) => {
      const address = privateKeyToAccount(k.privateKey).address
      const read = await Actions.accessKey
        .getRemainingLimit(client, {
          account: wallet.pot.address,
          accessKey: address,
          token: wallet.token,
        })
        .catch(() => null)
      // A key that Tempo does not know, or that ended, has nothing left to spend.
      const metadata = await Actions.accessKey
        .getMetadata(client, { account: wallet.pot.address, accessKey: address })
        .catch(() => null)
      const usable =
        metadata !== null &&
        !metadata.isRevoked &&
        metadata.expiry > BigInt(Math.floor(Date.now() / 1000))
      return {
        ...k,
        address,
        remaining: usable ? (read?.remaining ?? 0n) : 0n,
        periodEnd: read?.periodEnd ?? null,
      }
    }),
  )
}

/**
 * Runs `spend` with the first key that has more than `amount` left: the budget key, then each
 * live boost key. The fee is paid in the same currency and counts too, so a key needs a little
 * more than the amount. When Tempo refuses a key for its limit, the next key is tried.
 */
async function withKey<T>(
  wallet: Wallet,
  amount: bigint,
  spend: (account: ReturnType<typeof Account.fromSecp256k1>) => Promise<T>,
) {
  const keys = await keysOf(wallet)
  for (const key of keys.filter((k) => k.remaining > amount)) {
    try {
      const account = Account.fromSecp256k1(key.privateKey, { access: wallet.pot.address })
      return { result: await spend(account), key: key.address, boost: key.boost }
    } catch (error) {
      if (!overLimit(error)) throw error
    }
  }
  const [budget] = keys
  throw new AgentError('Over the limit.', 'limit', {
    amount: amount.toString(),
    remaining: budget!.remaining.toString(),
    periodEnd: budget!.periodEnd === null ? null : Number(budget!.periodEnd),
    boosts: keys.filter((k) => k.boost).map((k) => k.remaining.toString()),
  })
}

/** Whether an error means that the node's answer was lost, not that Tempo refused. */
const unreachable = (error: unknown) =>
  /HTTP request failed|fetch failed|timed out|Bad Gateway|Service Unavailable|502|503|504/i.test(
    String(error),
  )

/** Runs a read that sends nothing, again after a lost answer, at most three times. */
async function lost<T>(read: () => Promise<T>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read()
    } catch (error) {
      if (attempt >= 3 || !unreachable(error)) throw error
      await new Promise((done) => setTimeout(done, 1500 * attempt))
    }
  }
}

/** Pays `amount` of the budget's currency to `to` from the pot, with a key that has enough left. */
export async function pay(
  wallet: Wallet,
  to: string,
  amount: string,
  options: { token?: string; memo?: string } = {},
) {
  if (!isAddress(to)) throw new AgentError('The recipient address is not valid.', 'refused')
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0)
    throw new AgentError('Enter an amount such as 12.50.', 'refused')
  if (options.token && getAddress(options.token) !== getAddress(wallet.token))
    throw new AgentError('Your budget is in another currency. Pay in that one.', 'refused')
  if (options.memo !== undefined && new TextEncoder().encode(options.memo).length > 32)
    throw new AgentError('A memo has at most 32 bytes.', 'refused')
  const value = parseUnits(amount, decimals)
  const client = clientOf(wallet)
  const { result, key, boost } = await withKey(wallet, value, async (account) => {
    // The payment is signed once, so sending it again cannot pay twice: Tempo takes one
    // transaction with this hash at most. The node sometimes answers with an error page after
    // it took the transaction, so a failed send first looks for the receipt.
    const request = await lost(() =>
      client.prepareTransactionRequest({
        account,
        calls: [
          Actions.token.transfer.call({
            token: wallet.token,
            to,
            amount: value,
            ...(options.memo ? { memo: stringToHex(options.memo, { size: 32 }) } : {}),
          }),
        ],
        feeToken: wallet.token,
      } as never),
    )
    const serializedTransaction = (await client.signTransaction(request as never)) as Hex
    const hash = keccak256(serializedTransaction)
    for (let attempt = 1; ; attempt++) {
      try {
        return await client.sendRawTransactionSync({ serializedTransaction })
      } catch (error) {
        const landed = await client.getTransactionReceipt({ hash }).catch(() => null)
        if (landed) return landed
        // A refusal by Tempo, such as a spent limit, is final; only a lost answer is tried again.
        if (attempt >= 3 || !unreachable(error)) throw error
        await new Promise((done) => setTimeout(done, 1500 * attempt))
      }
    }
  })
  if (result.status !== 'success')
    throw new AgentError('Tempo took the payment, but it reverted.', 'refused', {
      hash: result.transactionHash,
    })
  return { hash: result.transactionHash, key, boost }
}

/**
 * Fetches a URL, and pays a 402 challenge of the Machine Payments Protocol from the pot with a
 * key that has enough left. A charge in another currency, or over what every key has left, is
 * not paid.
 */
export async function fetchPaid(
  wallet: Wallet,
  url: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
) {
  const mppx = Mppx.create({
    // The pot's keys exist on its network alone, so a charge on another chain is not paid.
    methods: [tempo({ feeToken: wallet.token, expectedChainId: chainIdOf(wallet) })],
    polyfill: false,
    fetch: fetcher,
  })
  const prepared = await mppx.prepareRequest(url, init)
  if (!prepared.payment) return { response: prepared.response, paid: null }
  const { request } = prepared.payment.challenge as { request: Record<string, unknown> }
  const amount = BigInt(String(request.amount ?? '0'))
  if (
    typeof request.currency !== 'string' ||
    getAddress(request.currency) !== getAddress(wallet.token)
  )
    throw new AgentError('The service asks for another currency than your budget.', 'refused', {
      currency: request.currency,
    })
  const { result, key, boost } = await withKey(wallet, amount, (account) =>
    prepared.payment!.pay({ account } as never),
  )
  return { response: result, paid: { amount: amount.toString(), key, boost } }
}

/**
 * The wallet store of the Tempo CLI for a pot: the pot is its account and the agent's budget
 * key its one key, on the pot's network. It holds the private key, so it goes to a file that
 * only the user can read.
 */
export function tempoStore(wallet: Wallet, budget: Pick<Status, 'expiry' | 'amount' | 'period'>) {
  const chainId = chainIdOf(wallet)
  return {
    'tempo-cli.store': {
      state: {
        accounts: [{ address: wallet.pot.address }],
        activeAccount: 0,
        accessKeys: [
          {
            address: privateKeyToAccount(wallet.key).address,
            access: wallet.pot.address,
            chainId,
            expiry: budget.expiry,
            keyType: 'secp256k1',
            privateKey: wallet.key,
            limits: [
              {
                token: wallet.token,
                limit: parseUnits(budget.amount, decimals).toString(),
                period: budget.period,
              },
            ],
          },
        ],
        chainId,
      },
      version: 0,
    },
  }
}
