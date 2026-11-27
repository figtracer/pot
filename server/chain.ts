// Everything the server does on Tempo. It holds no member key: it prepares
// requests, combines the members' approvals and submits them.

import { parseUnits } from 'viem'
import { Account, AccountConfig, Actions, createClient, P256 } from 'viem/tempo'
import { decode, encode } from '../shared/wire'
import type { Address, Owner } from '../shared/types'

export const token = '0x20c0000000000000000000000000000000000001'
export const decimals = 6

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

async function prepare(address: Address, saved: SavedConfig, call: { to: Address; data: string }) {
  const request = await client.prepareTransactionRequest({
    account: open(address, saved),
    // Raw calls only, so each member's device decodes what it signs.
    calls: [{ to: call.to, data: call.data as `0x${string}` }],
    // Its own nonce sequence, so open proposals do not block each other.
    nonceKey: BigInt(P256.randomPrivateKey()) >> 8n,
  } as never)
  return encode(request)
}

export function preparePayment(address: Address, saved: SavedConfig, to: Address, amount: string) {
  const call = Actions.token.transfer.call({ amount: parseUnits(amount, decimals), to, token })
  return prepare(address, saved, call)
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

export async function balance(address: Address) {
  const { amount } = await client.token.getBalance({ account: address, token })
  return amount.toString()
}

export async function fund(address: Address) {
  await Actions.faucet.fundSync(client, { account: address })
}
