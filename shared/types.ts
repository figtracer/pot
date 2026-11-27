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

export type PayDetail = { to: Address; amount: string; memo: string }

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

export type Pot = {
  id: string
  name: string
  status: 'lobby' | 'open'
  demo: boolean
  address: Address | null
  threshold: number
  // The saved configuration, so a device can rebuild what it is asked to sign.
  config: SavedConfig | null
  balance: string | null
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
