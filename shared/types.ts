// Shapes that the server returns and the web client reads.

import type { Network } from './network'

export type Address = `0x${string}`

export type Member = {
  address: Address
  name: string
  weight: number
  // `pending` asked to join an open pot and waits for the members' approval.
  status: 'active' | 'pending' | 'removed'
  // `local` keys live in one browser and exist for the solo demo.
  kind: 'passkey' | 'local'
}

export type Owner = { owner: Address; weight: number }

export type SavedConfig = { owners: Owner[]; salt: string; threshold: number; version: string }

// `token` is absent on payments made before pots held several currencies.
export type PayDetail = {
  to: Address
  amount: string
  memo: string
  token?: Address
  // Who asked for it in the pot's chat, when the bot made the request.
  asker?: string
}

export type ConfigDetail = { owners: Owner[]; threshold: number; summary: string }

/**
 * A budget for an agent: its key may spend `amount` of `token` in each `period` seconds, until
 * `expiry` in Unix seconds. Every field is part of the call, so a device can rebuild it.
 */
export type BudgetDetail = {
  agent: string
  key: Address
  token: Address
  amount: string
  period: number
  expiry: number
}

/** A one-time key for an agent that asked for more: it may spend `amount` once, until `expiry`. */
export type BoostDetail = {
  agent: string
  key: Address
  token: Address
  amount: string
  reason: string
  expiry: number
}

/** Ends one key of an agent for good. */
export type RevokeDetail = { agent: string; key: Address }

export type Proposal = {
  id: string
  kind: 'pay' | 'config' | 'budget' | 'boost' | 'revoke'
  detail: PayDetail | ConfigDetail | BudgetDetail | BoostDetail | RevokeDetail
  status: 'open' | 'sent' | 'failed' | 'void'
  by: Address
  approvals: Address[]
  // The prepared request, present only while the proposal is open.
  wire: string | null
  txHash: string | null
  error: string | null
  createdAt: number
}

/** What Tempo recorded for a landed proposal. */
export type Receipt = {
  hash: string
  ok: boolean
  block: number
  // When the block was made, in milliseconds, or null when Tempo did not say.
  at: number | null
  // The fee the pot paid, in base units of `token`.
  fee: { token: Address; amount: string } | null
}

export type Pot = {
  id: string
  name: string
  status: 'lobby' | 'open'
  demo: boolean
  // Where the pot's account is. A testnet pot holds test money.
  network: Network
  address: Address | null
  threshold: number
  // The saved configuration, so a device can rebuild what it is asked to sign.
  config: SavedConfig | null
  // The sum of every currency, in base units.
  balance: string | null
  // One entry for each currency the pot holds, largest first.
  balances: { token: Address; amount: string }[]
  // The glaze of the pot, a key of `glazes`.
  color: string
  // The title of the Telegram chat this pot lives in, or null.
  chat: string | null
  members: Member[]
  proposals: Proposal[]
  agents: Agent[]
}

/**
 * A one-time key that the members gave an agent on its request. `remaining` and `expiry` are
 * null until the key is active.
 */
export type Boost = {
  id: string
  key: Address
  amount: string
  reason: string
  // `refused` means the members turned the request down, or Tempo refused it.
  status: 'asked' | 'active' | 'revoked' | 'refused'
  // What the key can still spend, in base units, as Tempo reports it.
  remaining: string | null
  expiry: number
  proposalId: string
}

/**
 * An agent with a budget from the pot. A pot view shows no secret of it: the pairing code
 * goes only to the member who made it.
 */
export type Agent = {
  id: string
  name: string
  // The agent's key, once the agent has paired.
  key: Address | null
  // `pairing` waits for the agent, `asked` for the members' approval.
  status: 'pairing' | 'asked' | 'active' | 'revoked' | 'refused'
  token: Address
  amount: string
  period: number
  // Unix seconds, once the agent has paired.
  expiry: number | null
  // What is left in this period, in base units, and when the period ends, in Unix seconds.
  remaining: string | null
  periodEnd: number | null
  proposalId: string | null
  boosts: Boost[]
}

export type NewMember = {
  name: string
  address: Address
  credentialId: string
  publicKey: string
  kind: Member['kind']
}
