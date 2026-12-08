// Everything the server does on Tempo. It holds no member key: it prepares
// requests, combines the members' approvals and submits them. Its one key of
// its own is the tap, which holds test money and gives pots their share.
//
// A pot is on one network, so each call that reaches Tempo names that network.

import * as Derived from 'ox/Address'
import * as PublicKey from 'ox/PublicKey'
import { SignatureEnvelope } from 'ox/tempo'
import { concat, getAddress, isAddressEqual, keccak256, parseUnits, zeroAddress } from 'viem'
import { generatePrivateKey, toAccount } from 'viem/accounts'
import {
  Account,
  AccountConfig,
  Actions,
  Addresses,
  createClient,
  P256,
  Transaction,
} from 'viem/tempo'
import { decode, encode } from '../shared/wire'
import { currencies, currenciesOn, decimals } from '../shared/money'
import { chains, type Network } from '../shared/network'
import { keychainCall } from '../shared/rebuild'
import type {
  Address,
  BoostDetail,
  BudgetDetail,
  Owner,
  Receipt,
  RevokeDetail,
} from '../shared/types'

const token = currencies[0]!.token

const connect = (network: Network) => createClient({ chain: chains[network], feeToken: token })

export const clients: Record<Network, ReturnType<typeof connect>> = {
  testnet: connect('testnet'),
  mainnet: connect('mainnet'),
}

/**
 * Whether a network has configurable accounts, which a pot is. Tempo turns them on with an
 * upgrade, and from then on their precompile has code, as every active precompile does.
 */
export const live = async (network: Network) =>
  Boolean(await clients[network].getCode({ address: Addresses.configurableAccount }))

export type SavedConfig = ReturnType<typeof AccountConfig.toRpc>

/** Derives a new pot from its first owners. Sends nothing. */
export function derive(owners: Owner[], threshold: number) {
  const account = Account.fromConfig({
    address: 'infer',
    owners,
    // A random salt lets the same people hold more than one pot.
    salt: P256.randomPrivateKey(),
    threshold,
  })
  return { address: account.address as Address, config: AccountConfig.toRpc(account.config) }
}

/** Rebuilds the pot's account from the saved record, with no keys attached. */
function open(address: Address, saved: SavedConfig) {
  const config = AccountConfig.fromRpc(saved)
  return config.version === 0n
    ? Account.fromConfig({
        address: 'infer',
        owners: config.owners,
        salt: config.salt,
        threshold: config.threshold,
      })
    : Account.fromConfig({ ...config, address })
}

async function prepare(
  network: Network,
  address: Address,
  saved: SavedConfig,
  call: { to: Address; data: string },
  feeToken: Address = token,
) {
  const request = await clients[network].prepareTransactionRequest({
    account: open(address, saved),
    // Raw calls only, so each member's device decodes what it signs.
    calls: [{ to: call.to, data: call.data as `0x${string}` }],
    // Its own nonce sequence, so open proposals do not block each other.
    nonceKey: BigInt(P256.randomPrivateKey()) >> 8n,
    feeToken,
  } as never)
  return encode(request)
}

/** A payment in one currency. Its fee is paid in the same currency. */
export function preparePayment(
  network: Network,
  address: Address,
  saved: SavedConfig,
  to: Address,
  amount: string,
  currency: Address,
) {
  const call = Actions.token.transfer.call({
    amount: parseUnits(amount, decimals),
    to,
    token: currency,
  })
  return prepare(network, address, saved, call, currency)
}

export function prepareUpdate(
  network: Network,
  address: Address,
  saved: SavedConfig,
  next: { owners: Owner[]; threshold: number },
) {
  const call = Actions.accounts.updateConfig.call({
    currentConfig: AccountConfig.fromRpc(saved),
    nextConfig: next,
  })
  return prepare(network, address, saved, call)
}

/**
 * A call to the account keychain for an agent's key: a budget, a boost or a revoke. Its fee is
 * paid in `feeToken`, the currency of the agent's budget.
 */
export function prepareKeychain(
  network: Network,
  address: Address,
  saved: SavedConfig,
  kind: 'budget' | 'boost' | 'revoke',
  detail: BudgetDetail | BoostDetail | RevokeDetail,
  feeToken: Address,
) {
  return prepare(network, address, saved, keychainCall(kind, detail), feeToken)
}

/**
 * What an agent's key can still spend of `token` from the pot, in base units, and when its
 * period ends, in Unix seconds. A one-time limit has no period end.
 */
export async function remaining(network: Network, address: Address, key: Address, token: Address) {
  const read = await Actions.accessKey.getRemainingLimit(clients[network], {
    account: address,
    accessKey: key,
    token,
  })
  return {
    remaining: read.remaining.toString(),
    periodEnd: read.periodEnd ? Number(read.periodEnd) : null,
  }
}

/** The saved configuration after an update lands. */
export function updated(saved: SavedConfig, next: { owners: Owner[]; threshold: number }) {
  return AccountConfig.toRpc(AccountConfig.update(AccountConfig.fromRpc(saved), next))
}

/** Submits a prepared request with the approvals that the threshold needs. */
export async function submit(
  network: Network,
  address: Address,
  saved: SavedConfig,
  wire: string,
  signatures: string[],
) {
  return send(network, {
    ...decode(wire),
    // The account object does not survive JSON, so attach it again.
    account: open(address, saved),
    signatures,
  })
}

/**
 * Signs a prepared request, sends it and says how it ended. Tempo's node can answer with an
 * error page after it took the transaction, so the hash is made before the request goes and
 * a failed send looks for what Tempo recorded.
 */
async function send(network: Network, request: object) {
  const client = clients[network]
  const serializedTransaction = (await client.signTransaction(request as never)) as `0x${string}`
  const hash = keccak256(serializedTransaction)
  try {
    const mined = await client.sendRawTransactionSync({ serializedTransaction })
    return { hash: mined.transactionHash, ok: mined.status === 'success' }
  } catch (error) {
    const landed = await receipt(network, hash).catch(() => null)
    if (landed) return { hash, ok: landed.ok }
    // The caller keeps the hash, in case a later try shows that this one landed.
    throw Object.assign(error as object, { hash })
  }
}

/**
 * The digest that every owner signs to approve a prepared request. A member's device makes it
 * inside `signTransaction`, so the same call runs here with an account that signs nothing: it
 * repeats the steps of viem's Tempo account and keeps the digest.
 */
export async function approvalDigest(network: Network, wire: string) {
  let digest: `0x${string}` | undefined
  const refuse = async () => {
    throw new Error('This account only reads what an owner signs.')
  }
  const probe = toAccount({
    address: zeroAddress,
    signMessage: refuse,
    signTypedData: refuse,
    async signTransaction(transaction, options) {
      const serializer = (options?.serializer ??
        Transaction.serialize) as typeof Transaction.serialize
      const { accountSimulation, feePayerSignature, from } = transaction as {
        accountSimulation?: { config: SavedConfig; signer?: Address }
        feePayerSignature?: unknown
        from?: Address
      }
      if (!accountSimulation || !from) throw new Error('The request is not from a pot.')
      // A fee payer signs after the owners, so its signature is not part of what they sign.
      const presign = feePayerSignature ? { ...transaction, feePayerSignature: null } : transaction
      const payload = keccak256(await serializer(presign as never))
      const { signer = from } = accountSimulation
      digest = AccountConfig.getSignPayload({
        account: signer,
        config: AccountConfig.from(accountSimulation.config as never),
        // The owners of an access key approve a digest that is bound to the sender.
        payload: isAddressEqual(signer, from)
          ? payload
          : keccak256(concat(['0x04', payload, from])),
      })
      return '0x'
    },
  })
  await clients[network].signTransaction({ ...decode(wire), account: probe } as never)
  return digest!
}

/**
 * Whether `signature` is the signature of the key at `address` over `hash`. An owner's approval
 * is one over the approval digest, and a sign-in is one over the sign-in hash.
 */
export function signedBy(hash: `0x${string}`, address: Address, signature: string) {
  try {
    return SignatureEnvelope.verify(SignatureEnvelope.from(signature as `0x${string}`), {
      payload: hash,
      address,
    })
  } catch {
    // Text that is not a signature at all cannot be read.
    return false
  }
}

/**
 * The address of a P-256 public key, as viem's Tempo accounts derive it, or null for text that
 * is no public key.
 */
export function addressOf(publicKey: string): Address | null {
  try {
    return getAddress(Derived.fromPublicKey(PublicKey.fromHex(publicKey as `0x${string}`)))
  } catch {
    return null
  }
}

const hex = (value: unknown): value is `0x${string}` =>
  typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value)

/**
 * The signature of a passkey's answer, with the public key that the server stored. A device
 * that signs in with a passkey it has not seen cannot make it: the public key is part of the
 * signature, and the device learns that key only from the answer to the sign-in. So it sends
 * the parts of the passkey's answer. Null for anything that is not such an answer.
 */
export function passkeySignature(publicKey: string, answer: unknown) {
  try {
    const { authenticatorData, clientDataJSON, r, s } = answer as Record<string, unknown>
    if (!hex(authenticatorData) || typeof clientDataJSON !== 'string' || !hex(r) || !hex(s))
      return null
    return SignatureEnvelope.serialize({
      type: 'webAuthn',
      publicKey: PublicKey.fromHex(publicKey as `0x${string}`),
      metadata: { authenticatorData, clientDataJSON },
      signature: { r: BigInt(r), s: BigInt(s) },
    })
  } catch {
    return null
  }
}

/** The pot's balance in every currency of its network, in base units. */
export async function balances(network: Network, address: Address) {
  const held = currenciesOn(network)
  const amounts = await Promise.all(
    held.map((c) => clients[network].token.getBalance({ account: address, token: c.token })),
  )
  return held.map((c, i) => ({ token: c.token, amount: amounts[i]!.amount.toString() }))
}

/** Test dollars of each currency that a pot gets at one time. */
const GRANT = parseUnits('400', decimals)

export const newTap = generatePrivateKey

/**
 * Gives a pot test money, and says whether the transfer succeeded. Only testnet has a faucet.
 * It pays a million of each dollar, which no group holds, so it fills the tap and the tap pays
 * the pot a likely amount.
 */
export async function fund(address: Address, tap: `0x${string}`) {
  const account = Account.fromSecp256k1(tap)
  const held = await balances('testnet', account.address)
  if (held.some((b) => BigInt(b.amount) < GRANT * 2n))
    await Actions.faucet.fundSync(clients.testnet, { account: account.address })
  const request = await clients.testnet.prepareTransactionRequest({
    account,
    calls: held.map((b) =>
      Actions.token.transfer.call({ amount: GRANT, to: address, token: b.token }),
    ),
    // Its own nonce sequence, so two pots can fill at the same time.
    nonceKey: BigInt(P256.randomPrivateKey()) >> 8n,
  } as never)
  return (await send('testnet', { ...request, account })).ok
}

// Where Tempo collects the fee, and the topic of a token transfer.
const FEES = '0xfeec000000000000000000000000000000000000'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

type RawLog = { address: Address; topics: string[]; data: string; blockTimestamp?: string }

/** What Tempo recorded for a landed transaction: its block, its time and its fee. */
export async function receipt(network: Network, hash: string): Promise<Receipt | null> {
  const raw = (await clients[network].request({
    method: 'eth_getTransactionReceipt',
    params: [hash],
  } as never)) as { blockNumber: string; status: string; logs: RawLog[] } | null
  if (!raw) return null
  // The fee is a transfer from the pot to the fee collector, in the fee's currency.
  const paid = raw.logs.find(
    (log) => log.topics[0] === TRANSFER && log.topics[2]?.toLowerCase().endsWith(FEES.slice(2)),
  )
  const stamp = raw.logs.find((log) => log.blockTimestamp)?.blockTimestamp
  return {
    hash,
    ok: raw.status === '0x1',
    block: Number(raw.blockNumber),
    at: stamp ? Number(stamp) * 1000 : null,
    fee: paid ? { token: paid.address, amount: BigInt(paid.data).toString() } : null,
  }
}
