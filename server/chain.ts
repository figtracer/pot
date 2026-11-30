// Everything the server does on Tempo. It holds no member key: it prepares
// requests, combines the members' approvals and submits them. Its one key of
// its own is the tap, which holds test money and gives pots their share.

import { parseUnits } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { Account, AccountConfig, Actions, createClient, P256 } from 'viem/tempo'
import { decode, encode } from '../shared/wire'
import { currencies, decimals } from '../shared/money'
import type { Address, Owner, Receipt } from '../shared/types'

const token = currencies[0]!.token

export const client = createClient({ feeToken: token, testnet: true })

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
  address: Address,
  saved: SavedConfig,
  call: { to: Address; data: string },
  feeToken: Address = token,
) {
  const request = await client.prepareTransactionRequest({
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
  return prepare(address, saved, call, currency)
}

export function prepareUpdate(
  address: Address,
  saved: SavedConfig,
  next: { owners: Owner[]; threshold: number },
) {
  const call = Actions.accounts.updateConfig.call({
    currentConfig: AccountConfig.fromRpc(saved),
    nextConfig: next,
  })
  return prepare(address, saved, call)
}

/** The saved configuration after an update lands. */
export function updated(saved: SavedConfig, next: { owners: Owner[]; threshold: number }) {
  return AccountConfig.toRpc(AccountConfig.update(AccountConfig.fromRpc(saved), next))
}

/** Submits a prepared request with the approvals that the threshold needs. */
export async function submit(
  address: Address,
  saved: SavedConfig,
  wire: string,
  signatures: string[],
) {
  const receipt = await client.sendTransactionSync({
    ...decode(wire),
    // The account object does not survive JSON, so attach it again.
    account: open(address, saved),
    signatures,
  } as never)
  return { hash: receipt.transactionHash, ok: receipt.status === 'success' }
}

/** The pot's balance in every currency, in base units. */
export async function balances(address: Address) {
  const amounts = await Promise.all(
    currencies.map((c) => client.token.getBalance({ account: address, token: c.token })),
  )
  return currencies.map((c, i) => ({ token: c.token, amount: amounts[i]!.amount.toString() }))
}

/** Test dollars of each currency that a pot gets at one time. */
const GRANT = parseUnits('400', decimals)

export const newTap = generatePrivateKey

/**
 * Gives a pot test money. The faucet pays a million of each dollar, which no
 * group holds, so it fills the tap and the tap pays the pot a likely amount.
 */
export async function fund(address: Address, tap: `0x${string}`) {
  const account = Account.fromSecp256k1(tap)
  const held = await balances(account.address)
  if (held.some((b) => BigInt(b.amount) < GRANT * 2n))
    await Actions.faucet.fundSync(client, { account: account.address })
  await client.sendTransactionSync({
    account,
    calls: currencies.map((c) =>
      Actions.token.transfer.call({ amount: GRANT, to: address, token: c.token }),
    ),
    // Its own nonce sequence, so two pots can fill at the same time.
    nonceKey: BigInt(P256.randomPrivateKey()) >> 8n,
  } as never)
}

// Where Tempo collects the fee, and the topic of a token transfer.
const FEES = '0xfeec000000000000000000000000000000000000'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

type RawLog = { address: Address; topics: string[]; data: string; blockTimestamp?: string }

/** What Tempo recorded for a landed transaction: its block, its time and its fee. */
export async function receipt(hash: string): Promise<Receipt | null> {
  const raw = (await client.request({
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
