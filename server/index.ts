// The pot server: a mailbox between members. It stores each pot's
// configuration, which Tempo keeps only as a hash, and carries prepared
// requests and approvals between devices. It never holds a member key.

import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { Hono } from 'hono'
import { serveStatic } from 'hono/bun'
import { isAddress, isAddressEqual } from 'viem'
import type {
  Address,
  ConfigDetail,
  Member,
  NewMember,
  Owner,
  PayDetail,
  Pot,
  Proposal,
} from '../shared/types'
import * as chain from './chain'

const db = new Database(process.env.POT_DB ?? 'pot.sqlite', { create: true })
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS pots (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, demo INTEGER NOT NULL,
    creator_token TEXT NOT NULL, address TEXT, config TEXT, threshold INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    pot_id TEXT NOT NULL, address TEXT NOT NULL, name TEXT NOT NULL, weight INTEGER NOT NULL,
    status TEXT NOT NULL, kind TEXT NOT NULL, credential_id TEXT NOT NULL,
    public_key TEXT NOT NULL, joined_at INTEGER NOT NULL,
    PRIMARY KEY (pot_id, address)
  );
  CREATE INDEX IF NOT EXISTS members_credential ON members (credential_id);
  CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY, pot_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL,
    wire TEXT NOT NULL, status TEXT NOT NULL, by TEXT NOT NULL, tx_hash TEXT, error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS approvals (
    proposal_id TEXT NOT NULL, address TEXT NOT NULL, signature TEXT NOT NULL,
    PRIMARY KEY (proposal_id, address)
  );
`)

type PotRow = {
  id: string
  name: string
  status: Pot['status']
  demo: number
  creator_token: string
  address: Address | null
  config: string | null
  threshold: number
}
type MemberRow = Member & { pot_id: string; credential_id: string; public_key: string }
type ProposalRow = {
  id: string
  pot_id: string
  kind: Proposal['kind']
  detail: string
  wire: string
  status: Proposal['status']
  by: Address
  tx_hash: string | null
  error: string | null
  created_at: number
}

class Refusal extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 | 429 = 400,
  ) {
    super(message)
  }
}

const alphabet = '23456789abcdefghjkmnpqrstuvwxyz'
const id = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => alphabet[b % alphabet.length]).join('')

const text = (value: unknown, max: number) => {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed || trimmed.length > max) throw new Refusal(`Give 1 to ${max} characters.`)
  return trimmed
}

const same = (a: string, b: string) => isAddressEqual(a as Address, b as Address)

function potRow(potId: string) {
  const row = db.query('SELECT * FROM pots WHERE id = ?').get(potId) as PotRow | null
  if (!row) throw new Refusal('No such pot.', 404)
  return row
}

const memberRows = (potId: string) =>
  db.query('SELECT * FROM members WHERE pot_id = ? ORDER BY joined_at, rowid').all(potId) as MemberRow[]

const active = (potId: string) => memberRows(potId).filter((m) => m.status === 'active')

/** Checks Tempo's limits on a set of owners and a threshold. */
function check(owners: Owner[], threshold: number) {
  if (owners.length < 1 || owners.length > 48) throw new Refusal('A pot has 1 to 48 members.')
  if (owners.some((o) => !Number.isInteger(o.weight) || o.weight < 1))
    throw new Refusal('Each weight is at least 1.')
  if (owners.reduce((sum, o) => sum + o.weight, 0) > 255)
    throw new Refusal('The weights total at most 255.')
  const reach = owners
    .map((o) => o.weight)
    .sort((a, b) => b - a)
    .slice(0, 8)
    .reduce((sum, w) => sum + w, 0)
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > reach)
    throw new Refusal(`The threshold must be 1 to ${reach}.`)
}

// Balances change only when a transaction lands, so a short cache is enough.
const balances = new Map<string, { at: number; value: string | null }>()
async function balanceOf(address: Address) {
  const hit = balances.get(address)
  if (hit && Date.now() - hit.at < 2500) return hit.value
  const value = await chain.balance(address).catch(() => hit?.value ?? null)
  balances.set(address, { at: Date.now(), value })
  return value
}

async function view(potId: string): Promise<Pot> {
  const row = potRow(potId)
  const proposals = db
    .query('SELECT * FROM proposals WHERE pot_id = ? ORDER BY created_at DESC LIMIT 40')
    .all(potId) as ProposalRow[]
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    demo: row.demo === 1,
    address: row.address,
    threshold: row.threshold,
    config: row.config ? JSON.parse(row.config) : null,
    balance: row.address ? await balanceOf(row.address) : null,
    members: memberRows(potId)
      .filter((m) => m.status !== 'removed')
      .map(({ address, name, weight, status, kind }) => ({ address, name, weight, status, kind })),
    proposals: proposals.map((p) => ({
      id: p.id,
      kind: p.kind,
      detail: JSON.parse(p.detail),
      status: p.status,
      by: p.by,
      approvals: (
        db.query('SELECT address FROM approvals WHERE proposal_id = ?').all(p.id) as {
          address: Address
        }[]
      ).map((a) => a.address),
      wire: p.status === 'open' ? p.wire : null,
      txHash: p.tx_hash,
      error: p.error,
      createdAt: p.created_at,
    })),
  }
}

const ownersOf = (row: PotRow) => (JSON.parse(row.config!) as chain.SavedConfig).owners as Owner[]

/** Picks approvals that reach the threshold with none to spare. Tempo rejects a spare one. */
function pick(approvals: { address: Address; signature: string }[], owners: Owner[], threshold: number) {
  const weighted = approvals
    .map((a) => ({ ...a, weight: owners.find((o) => same(o.owner, a.address))?.weight ?? 0 }))
    .filter((a) => a.weight > 0)
    .sort((a, b) => b.weight - a.weight)
  const chosen = []
  let total = 0
  for (const approval of weighted) {
    if (total >= threshold) break
    chosen.push(approval)
    total += approval.weight
  }
  if (total < threshold) return null
  for (let i = chosen.length - 1; i >= 0; i--) {
    if (total - chosen[i]!.weight >= threshold) {
      total -= chosen[i]!.weight
      chosen.splice(i, 1)
    }
  }
  return chosen.map((a) => a.signature)
}

/** Applies a landed configuration update to the saved record. */
function applyUpdate(row: PotRow, detail: ConfigDetail) {
  const config = chain.updated(JSON.parse(row.config!), detail)
  db.query('UPDATE pots SET config = ?, threshold = ? WHERE id = ?').run(
    JSON.stringify(config),
    detail.threshold,
    row.id,
  )
  for (const member of memberRows(row.id)) {
    const owner = detail.owners.find((o) => same(o.owner, member.address))
    const status = owner ? 'active' : member.status === 'pending' ? 'pending' : 'removed'
    db.query('UPDATE members SET status = ?, weight = ? WHERE pot_id = ? AND address = ?').run(
      status,
      owner?.weight ?? member.weight,
      row.id,
      member.address,
    )
  }
  // The update raised the version, which voids every approval collected before it.
  db.query(
    "UPDATE proposals SET status = 'void', error = 'The members changed before this was approved.' WHERE pot_id = ? AND status = 'open'",
  ).run(row.id)
}

const sending = new Set<string>()

/** Submits a proposal once its approvals reach the threshold. */
async function settle(proposalId: string) {
  if (sending.has(proposalId)) return
  const proposal = db.query('SELECT * FROM proposals WHERE id = ?').get(proposalId) as ProposalRow
  if (proposal.status !== 'open') return
  const row = potRow(proposal.pot_id)
  const approvals = db
    .query('SELECT address, signature FROM approvals WHERE proposal_id = ?')
    .all(proposalId) as { address: Address; signature: string }[]
  const signatures = pick(approvals, ownersOf(row), row.threshold)
  if (!signatures) return

  sending.add(proposalId)
  try {
    const { hash, ok } = await chain.submit(row.address!, JSON.parse(row.config!), proposal.wire, signatures)
    balances.delete(row.address!)
    if (!ok) {
      db.query("UPDATE proposals SET status = 'failed', tx_hash = ?, error = ? WHERE id = ?").run(
        hash,
        'The transaction reverted. Check the balance.',
        proposalId,
      )
      return
    }
    if (proposal.kind === 'config') applyUpdate(row, JSON.parse(proposal.detail))
    db.query("UPDATE proposals SET status = 'sent', tx_hash = ?, error = NULL WHERE id = ?").run(
      hash,
      proposalId,
    )
  } catch (error) {
    const message = (error as { shortMessage?: string; details?: string }).details ?? String(error)
    db.query("UPDATE proposals SET status = 'failed', error = ? WHERE id = ?").run(
      message.slice(0, 240),
      proposalId,
    )
  } finally {
    sending.delete(proposalId)
  }
}

// A public demo needs a little protection against scripted floods.
const hits = new Map<string, { at: number; count: number }>()
function limit(key: string, max: number, windowMs: number) {
  const now = Date.now()
  const hit = hits.get(key)
  if (!hit || now - hit.at > windowMs) return void hits.set(key, { at: now, count: 1 })
  if (++hit.count > max) throw new Refusal('Too many requests. Try again in a minute.', 429)
}

function newMember(body: Partial<NewMember>): NewMember {
  if (!body.address || !isAddress(body.address)) throw new Refusal('The key address is not valid.')
  return {
    name: text(body.name, 24),
    address: body.address,
    credentialId: text(body.credentialId, 512),
    publicKey: text(body.publicKey, 512),
    kind: body.kind === 'local' ? 'local' : 'passkey',
  }
}

function addMember(potId: string, member: NewMember, status: Member['status']) {
  db.query(
    'INSERT INTO members (pot_id, address, name, weight, status, kind, credential_id, public_key, joined_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
  ).run(
    potId,
    member.address,
    member.name,
    status,
    member.kind,
    member.credentialId,
    member.publicKey,
    Date.now(),
  )
}

const api = new Hono()

api.onError((error, c) => {
  if (error instanceof Refusal) return c.json({ error: error.message }, error.status)
  console.error(error)
  const details = (error as { details?: string }).details
  return c.json({ error: details ?? 'Something went wrong on the server.' }, 500)
})

// Opens a lobby. The pot has no address until the lobby closes.
api.post('/pots', async (c) => {
  limit(`create:${c.req.header('x-forwarded-for') ?? 'local'}`, 40, 3_600_000)
  const body = await c.req.json()
  const potId = id(10)
  const creatorToken = id(24)
  db.query(
    "INSERT INTO pots (id, name, status, demo, creator_token, threshold, created_at) VALUES (?, ?, 'lobby', ?, ?, 1, ?)",
  ).run(potId, text(body.name, 32), body.demo ? 1 : 0, creatorToken, Date.now())
  addMember(potId, newMember(body.member ?? {}), 'active')
  return c.json({ id: potId, creatorToken })
})

api.get('/pots/:id', async (c) => c.json(await view(c.req.param('id'))))

// Joins a lobby, or asks to join a pot that is already open.
api.post('/pots/:id/members', async (c) => {
  const row = potRow(c.req.param('id'))
  const member = newMember(await c.req.json())
  const members = memberRows(row.id)
  if (members.some((m) => same(m.address, member.address) && m.status !== 'removed'))
    throw new Refusal('This key is already in the pot.', 409)
  if (members.filter((m) => m.status !== 'removed').length >= 48)
    throw new Refusal('The pot is full.', 409)
  db.query('DELETE FROM members WHERE pot_id = ? AND address = ?').run(row.id, member.address)
  addMember(row.id, member, row.status === 'lobby' ? 'active' : 'pending')
  return c.json(await view(row.id))
})

// Closes the lobby. The address is derived from the members, and nothing is sent.
api.post('/pots/:id/seal', async (c) => {
  const row = potRow(c.req.param('id'))
  const body = await c.req.json()
  if (row.status !== 'lobby') throw new Refusal('The lobby is already closed.', 409)
  if (body.creatorToken !== row.creator_token)
    throw new Refusal('Only the person who opened the lobby can close it.', 403)
  const weights = (body.weights ?? {}) as Record<string, number>
  const owners = active(row.id).map((m) => ({
    owner: m.address,
    weight: Number(weights[m.address] ?? 1),
  }))
  const threshold = Number(body.threshold)
  check(owners, threshold)
  const { address, config } = chain.derive(owners, threshold)
  db.query("UPDATE pots SET status = 'open', address = ?, config = ?, threshold = ? WHERE id = ?").run(
    address,
    JSON.stringify(config),
    threshold,
    row.id,
  )
  for (const owner of owners)
    db.query('UPDATE members SET weight = ? WHERE pot_id = ? AND address = ?').run(
      owner.weight,
      row.id,
      owner.owner,
    )
  return c.json(await view(row.id))
})

// Adds test dollars from the testnet faucet.
api.post('/pots/:id/fund', async (c) => {
  const row = potRow(c.req.param('id'))
  if (!row.address) throw new Refusal('Close the lobby first.', 409)
  limit(`fund:${row.id}`, 1, 60_000)
  await chain.fund(row.address)
  balances.delete(row.address)
  return c.json(await view(row.id))
})

// Prepares one request for the members to approve.
api.post('/pots/:id/proposals', async (c) => {
  const row = potRow(c.req.param('id'))
  const body = await c.req.json()
  if (row.status !== 'open' || !row.address || !row.config)
    throw new Refusal('Close the lobby first.', 409)
  limit(`propose:${row.id}`, 30, 600_000)
  const members = memberRows(row.id)
  const by = members.find((m) => m.status === 'active' && same(m.address, body.by ?? '0x'))
  if (!by) throw new Refusal('Only members can propose.', 403)
  const saved = JSON.parse(row.config) as chain.SavedConfig
  const owners = ownersOf(row)
  const name = (address: string) => members.find((m) => same(m.address, address))?.name ?? 'someone'

  let kind: Proposal['kind'] = 'config'
  let detail: PayDetail | ConfigDetail
  let wire: string
  try {
    if (body.kind === 'pay') {
      if (!isAddress(body.to ?? '')) throw new Refusal('The recipient address is not valid.')
      if (!/^\d{1,9}(\.\d{1,6})?$/.test(body.amount ?? '') || Number(body.amount) <= 0)
        throw new Refusal('Enter an amount such as 12.50.')
      kind = 'pay'
      detail = { to: body.to, amount: body.amount, memo: String(body.memo ?? '').slice(0, 60) }
      wire = await chain.preparePayment(row.address, saved, body.to, body.amount)
    } else {
      let next: Owner[]
      let threshold = row.threshold
      let summary: string
      if (body.kind === 'add') {
        const pending = members.find((m) => m.status === 'pending' && same(m.address, body.member ?? '0x'))
        if (!pending) throw new Refusal('Nobody with this key asked to join.', 404)
        next = [...owners, { owner: pending.address, weight: 1 }]
        summary = `Add ${pending.name}`
      } else if (body.kind === 'remove') {
        next = owners.filter((o) => !same(o.owner, body.member ?? '0x'))
        if (next.length === owners.length) throw new Refusal('This key is not a member.', 404)
        // Keep the pot usable: the people who stay must still reach the threshold.
        threshold = Math.min(threshold, next.reduce((sum, o) => sum + o.weight, 0))
        summary = `Remove ${name(body.member)}`
      } else if (body.kind === 'threshold') {
        next = owners
        threshold = Number(body.threshold)
        if (threshold === row.threshold) throw new Refusal('That is the current threshold.')
        summary = `Change approvals needed to ${threshold}`
      } else throw new Refusal('Unknown proposal kind.')
      check(next, threshold)
      detail = { owners: next, threshold, summary }
      wire = await chain.prepareUpdate(row.address, saved, { owners: next, threshold })
    }
  } catch (error) {
    if (error instanceof Refusal) throw error
    console.error(error)
    throw new Refusal('Tempo could not prepare this. Add money to the pot so it can pay the fee.', 409)
  }

  db.query(
    "INSERT INTO proposals (id, pot_id, kind, detail, wire, status, by, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
  ).run(id(12), row.id, kind, JSON.stringify(detail), wire, by.address, Date.now())
  return c.json(await view(row.id))
})

// Records one member's approval and submits once the threshold is reached.
api.post('/proposals/:id/approvals', async (c) => {
  const proposal = db.query('SELECT * FROM proposals WHERE id = ?').get(c.req.param('id')) as
    | ProposalRow
    | null
  if (!proposal) throw new Refusal('No such proposal.', 404)
  if (proposal.status !== 'open') throw new Refusal('This proposal is closed.', 409)
  const body = await c.req.json()
  const row = potRow(proposal.pot_id)
  const owner = ownersOf(row).find((o) => same(o.owner, body.address ?? '0x'))
  if (!owner) throw new Refusal('Only members can approve.', 403)
  if (typeof body.signature !== 'string' || !body.signature.startsWith('0x'))
    throw new Refusal('The approval is not valid.')
  db.query('INSERT OR IGNORE INTO approvals (proposal_id, address, signature) VALUES (?, ?, ?)').run(
    proposal.id,
    owner.owner,
    body.signature,
  )
  await settle(proposal.id)
  return c.json(await view(row.id))
})

// A proposer can withdraw an open proposal.
api.post('/proposals/:id/cancel', async (c) => {
  const body = await c.req.json()
  const proposal = db.query('SELECT * FROM proposals WHERE id = ?').get(c.req.param('id')) as
    | ProposalRow
    | null
  if (!proposal) throw new Refusal('No such proposal.', 404)
  if (!same(proposal.by, body.by ?? '0x')) throw new Refusal('Only the proposer can cancel.', 403)
  db.query("UPDATE proposals SET status = 'void', error = 'Cancelled.' WHERE id = ? AND status = 'open'").run(
    proposal.id,
  )
  return c.json(await view(proposal.pot_id))
})

// Finds the public key and pots of a passkey, so a member can sign in on a new device.
api.get('/credentials/:id', (c) => {
  const rows = db
    .query(
      "SELECT m.address, m.public_key, m.name, p.id, p.name AS pot FROM members m JOIN pots p ON p.id = m.pot_id WHERE m.credential_id = ? AND m.status != 'removed'",
    )
    .all(c.req.param('id')) as { address: Address; public_key: string; name: string; id: string; pot: string }[]
  if (!rows.length) throw new Refusal('This passkey is not in any pot.', 404)
  return c.json({
    address: rows[0]!.address,
    publicKey: rows[0]!.public_key,
    name: rows[0]!.name,
    pots: rows.map((r) => ({ id: r.id, name: r.pot })),
  })
})

const app = new Hono()
app.route('/api', api)

// In production the same process serves the built web client.
if (existsSync('web/dist')) {
  app.use('/*', serveStatic({ root: 'web/dist' }))
  app.get('*', serveStatic({ path: 'web/dist/index.html' }))
}

const port = Number(process.env.PORT ?? 8787)
console.log(`pot server on http://localhost:${port}`)

export default { port, fetch: app.fetch, idleTimeout: 60 }
