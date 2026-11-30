// Shapes that the server returns and the web client reads.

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
  // Set when the payment is a bounty's payout.
  bounty?: string
  // Who asked for it in the pot's chat, when the bot made the request.
  asker?: string
}

/** Someone's answer to a bounty: who they are, where to pay them, and their work. */
export type Claim = { id: string; name: string; address: Address; link: string; createdAt: number }

/** Work the pot will pay for. Anyone can claim it; the members approve the payout. */
export type Bounty = {
  id: string
  title: string
  // The issue or task, or empty.
  link: string
  amount: string
  token: Address
  // `paying` while the members approve the payout to one claim.
  status: 'open' | 'paying' | 'paid' | 'closed'
  by: Address
  createdAt: number
  claims: Claim[]
  // The claim being paid, or that was paid.
  claimId: string | null
  txHash: string | null
}

export type ConfigDetail = { owners: Owner[]; threshold: number; summary: string }

export type Proposal = {
  id: string
  kind: 'pay' | 'config'
  detail: PayDetail | ConfigDetail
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
  // A `bounty` pot shows its bounties to anyone with the link.
  kind: 'group' | 'bounty'
  // The title of the Telegram chat this pot lives in, or null.
  chat: string | null
  bounties: Bounty[]
  members: Member[]
  proposals: Proposal[]
}

export type NewMember = {
  name: string
  address: Address
  credentialId: string
  publicKey: string
  kind: Member['kind']
}
