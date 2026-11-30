// The pot server: a mailbox between members. It stores each pot's
// configuration, which Tempo keeps only as a hash, and carries prepared
// requests and approvals between devices. It never holds a member key.
//
// This module is the whole API. It runs on any SQLite store that offers the
// three calls in `Db`: Bun's in `index.ts`, a Durable Object's in `worker.ts`.

import { Hono } from 'hono'
import { isAddress, isAddressEqual } from 'viem'
import { currencies, isGlaze } from '../shared/money'
import type {
  Address,
  Bounty,
  Claim,
  ConfigDetail,
  Member,
  NewMember,
  Owner,
  PayDetail,
  Pot,
  Proposal,
  Receipt,
} from '../shared/types'
import { type BotOptions, createBot } from './bot'
import { cardOf } from './card'
import * as chain from './chain'
import { escape } from './telegram'

/** The SQLite calls the API needs. Parameters bind to `?` in order. */
export type Db = {
  all: <T>(sql: string, ...params: unknown[]) => T[]
  get: <T>(sql: string, ...params: unknown[]) => T | null
  run: (sql: string, ...params: unknown[]) => void
}

export const schema = `
  CREATE TABLE IF NOT EXISTS pots (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, demo INTEGER NOT NULL,
    creator_token TEXT NOT NULL, address TEXT, config TEXT, threshold INTEGER NOT NULL,
    created_at INTEGER NOT NULL, color TEXT NOT NULL DEFAULT 'cream',
    kind TEXT NOT NULL DEFAULT 'group'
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
  CREATE TABLE IF NOT EXISTS bounties (
    id TEXT PRIMARY KEY, pot_id TEXT NOT NULL, title TEXT NOT NULL, link TEXT NOT NULL,
    amount TEXT NOT NULL, token TEXT NOT NULL, status TEXT NOT NULL, by TEXT NOT NULL,
    proposal_id TEXT, claim_id TEXT, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY, bounty_id TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL,
    link TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chats (
    chat_id TEXT PRIMARY KEY, pot_id TEXT NOT NULL, title TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_invites (
    token TEXT PRIMARY KEY, chat_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_posts (
    proposal_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_log (
    chat_id TEXT NOT NULL, at INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS approvals (
    proposal_id TEXT NOT NULL, address TEXT NOT NULL, signature TEXT NOT NULL,
    PRIMARY KEY (proposal_id, address)
  );
`

type PotRow = {
  id: string
  name: string
  status: Pot['status']
  demo: number
  creator_token: string
  address: Address | null
  config: string | null
  threshold: number
  color: string | null
  kind: Pot['kind'] | null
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
  Array.from(
    crypto.getRandomValues(new Uint8Array(length)),
    (b) => alphabet[b % alphabet.length],
  ).join('')

const text = (value: unknown, max: number) => {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed || trimmed.length > max) throw new Refusal(`Give 1 to ${max} characters.`)
  return trimmed
}

const same = (a: string, b: string) => isAddressEqual(a as Address, b as Address)

/** Builds the API over one store. With `bot`, the pots can live in Telegram chats. */
export function createApi(
  db: Db,
  options: {
    bot?: BotOptions
    /** Sends a prepared request to Tempo. Tests pass one that fails on purpose. */
    submit?: typeof chain.submit
    /** How long to wait before a submission is tried again. Default 4 seconds. */
    retryMs?: number
  } = {},
) {
  // Stores made before pots had a colour or a kind gain the columns here.
  for (const column of [
    "color TEXT NOT NULL DEFAULT 'cream'",
    "kind TEXT NOT NULL DEFAULT 'group'",
  ]) {
    try {
      db.run(`ALTER TABLE pots ADD COLUMN ${column}`)
    } catch {
      // The column is already there.
    }
  }

  function potRow(potId: string) {
    const row = db.get('SELECT * FROM pots WHERE id = ?', potId) as PotRow | null
    if (!row) throw new Refusal('No such pot.', 404)
    return row
  }

  const memberRows = (potId: string) =>
    db.all('SELECT * FROM members WHERE pot_id = ? ORDER BY joined_at, rowid', potId) as MemberRow[]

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
  type Held = { token: Address; amount: string }[]
  const balances = new Map<string, { at: number; value: Held | null }>()
  async function balancesOf(address: Address) {
    const hit = balances.get(address)
    if (hit && Date.now() - hit.at < 2500) return hit.value
    const value = await chain.balances(address).catch(() => hit?.value ?? null)
    balances.set(address, { at: Date.now(), value })
    return value
  }

  type BountyRow = {
    id: string
    pot_id: string
    title: string
    link: string
    amount: string
    token: Address
    status: Bounty['status']
    by: Address
    proposal_id: string | null
    claim_id: string | null
    created_at: number
  }
  type ClaimRow = { id: string; name: string; address: Address; link: string; created_at: number }

  /** A bounty follows its payout: paid when the proposal lands, open again if it does not. */
  function syncBounties(potId: string) {
    db.run(
      "UPDATE bounties SET status = 'paid' WHERE pot_id = ? AND status = 'paying' AND proposal_id IN (SELECT id FROM proposals WHERE status = 'sent')",
      potId,
    )
    db.run(
      "UPDATE bounties SET status = 'open', proposal_id = NULL, claim_id = NULL WHERE pot_id = ? AND status = 'paying' AND proposal_id IN (SELECT id FROM proposals WHERE status IN ('void', 'failed'))",
      potId,
    )
  }

  function bountiesOf(potId: string): Bounty[] {
    const rows = db.all(
      'SELECT * FROM bounties WHERE pot_id = ? ORDER BY created_at DESC LIMIT 60',
      potId,
    ) as BountyRow[]
    return rows.map((b) => ({
      id: b.id,
      title: b.title,
      link: b.link,
      amount: b.amount,
      token: b.token,
      status: b.status,
      by: b.by,
      createdAt: b.created_at,
      claims: (
        db.all(
          'SELECT * FROM claims WHERE bounty_id = ? ORDER BY created_at LIMIT 30',
          b.id,
        ) as ClaimRow[]
      ).map((c): Claim => ({
        id: c.id,
        name: c.name,
        address: c.address,
        link: c.link,
        createdAt: c.created_at,
      })),
      claimId: b.claim_id,
      txHash: b.proposal_id
        ? ((
            db.get('SELECT tx_hash FROM proposals WHERE id = ?', b.proposal_id) as {
              tx_hash: string | null
            } | null
          )?.tx_hash ?? null)
        : null,
    }))
  }

  /** An http or https address, or an empty string when none is needed. */
  function link(value: unknown, required: boolean) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (!text && !required) return ''
    try {
      const url = new URL(text)
      if ((url.protocol === 'https:' || url.protocol === 'http:') && text.length <= 300) return text
    } catch {
      // Falls through to the refusal.
    }
    throw new Refusal('Give a link that starts with https://.')
  }

  const amountOf = (value: unknown) => {
    if (typeof value !== 'string' || !/^\d{1,9}(\.\d{1,6})?$/.test(value) || Number(value) <= 0)
      throw new Refusal('Enter an amount such as 12.50.')
    return value
  }

  async function view(potId: string): Promise<Pot> {
    const row = potRow(potId)
    const proposals = db.all(
      'SELECT * FROM proposals WHERE pot_id = ? ORDER BY created_at DESC LIMIT 40',
      potId,
    ) as ProposalRow[]
    const held = row.address ? await balancesOf(row.address) : null
    // A proposal that waits on Tempo is tried again as its members look at the pot.
    for (const p of proposals) {
      if (sending.has(p.id)) continue
      const tried = tries.get(p.id)
      if (p.status !== 'open' || !tried || Date.now() - tried.at < (options.retryMs ?? 4000))
        continue
      tries.set(p.id, { ...tried, at: Date.now() })
      void settle(p.id)
        .then(() => bot?.show(p.id))
        .catch((error) => console.error(error))
    }
    syncBounties(potId)
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      demo: row.demo === 1,
      address: row.address,
      threshold: row.threshold,
      config: row.config ? JSON.parse(row.config) : null,
      balance: held ? held.reduce((sum, b) => sum + BigInt(b.amount), 0n).toString() : null,
      balances: (held ?? [])
        .filter((b) => b.amount !== '0')
        // Largest first; equal amounts keep the order of `currencies`.
        .sort((a, b) => Number(BigInt(b.amount) - BigInt(a.amount))),
      color: row.color ?? 'cream',
      kind: row.kind ?? 'group',
      bounties: bountiesOf(potId),
      chat: bot?.chat(potId) ?? null,
      members: memberRows(potId)
        .filter((m) => m.status !== 'removed')
        .map(({ address, name, weight, status, kind }) => ({
          address,
          name,
          weight,
          status,
          kind,
        })),
      proposals: proposals.map((p) => ({
        id: p.id,
        kind: p.kind,
        detail: JSON.parse(p.detail),
        status: p.status,
        by: p.by,
        approvals: (
          db.all('SELECT address FROM approvals WHERE proposal_id = ? ORDER BY rowid', p.id) as {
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
  function pick(
    approvals: { address: Address; signature: string }[],
    owners: Owner[],
    threshold: number,
  ) {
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
    db.run(
      'UPDATE pots SET config = ?, threshold = ? WHERE id = ?',
      JSON.stringify(config),
      detail.threshold,
      row.id,
    )
    for (const member of memberRows(row.id)) {
      const owner = detail.owners.find((o) => same(o.owner, member.address))
      const status = owner ? 'active' : member.status === 'pending' ? 'pending' : 'removed'
      db.run(
        'UPDATE members SET status = ?, weight = ? WHERE pot_id = ? AND address = ?',
        status,
        owner?.weight ?? member.weight,
        row.id,
        member.address,
      )
    }
    // The update raised the version, which voids every approval collected before it.
    db.run(
      "UPDATE proposals SET status = 'void', error = 'The members changed before this was approved.' WHERE pot_id = ? AND status = 'open'",
      row.id,
    )
  }

  const sending = new Set<string>()
  const receipts = new Map<string, Receipt>()

  // A submission can fail because Tempo's node did not answer, which says
  // nothing about the request. Such a proposal stays open and is tried again.
  const tries = new Map<string, { count: number; at: number }>()
  const MAX_TRIES = 8
  const unreachable = (message: string) =>
    /<!DOCTYPE|<html|HTTP request failed|fetch failed|timed? ?out|\b50\d\b|\b429\b|ECONN|network/i.test(
      message,
    )
  // Each request has its own nonce sequence, so a used nonce means it already landed.
  const landed = (message: string) =>
    /nonce too low|nonce.*(used|consumed)|already known/i.test(message)

  /** Submits a proposal once its approvals reach the threshold. */
  async function settle(proposalId: string) {
    if (sending.has(proposalId)) return
    const proposal = db.get('SELECT * FROM proposals WHERE id = ?', proposalId) as ProposalRow
    if (proposal.status !== 'open') return
    const row = potRow(proposal.pot_id)
    const approvals = db.all(
      'SELECT address, signature FROM approvals WHERE proposal_id = ?',
      proposalId,
    ) as { address: Address; signature: string }[]
    const signatures = pick(approvals, ownersOf(row), row.threshold)
    if (!signatures) return

    sending.add(proposalId)
    try {
      const { hash, ok } = await (options.submit ?? chain.submit)(
        row.address!,
        JSON.parse(row.config!),
        proposal.wire,
        signatures,
      )
      balances.delete(row.address!)
      if (!ok) {
        db.run(
          "UPDATE proposals SET status = 'failed', tx_hash = ?, error = ? WHERE id = ?",
          hash,
          'The transaction reverted. Check the balance.',
          proposalId,
        )
        return
      }
      if (proposal.kind === 'config') applyUpdate(row, JSON.parse(proposal.detail))
      db.run(
        "UPDATE proposals SET status = 'sent', tx_hash = ?, error = NULL WHERE id = ?",
        hash,
        proposalId,
      )
    } catch (error) {
      const message =
        (error as { shortMessage?: string; details?: string }).details ?? String(error)
      const count = (tries.get(proposalId)?.count ?? 0) + 1
      tries.set(proposalId, { count, at: Date.now() })
      if (count > 1 && landed(message)) {
        // An earlier try got through and only its answer was lost.
        balances.delete(row.address!)
        if (proposal.kind === 'config') applyUpdate(row, JSON.parse(proposal.detail))
        db.run("UPDATE proposals SET status = 'sent', error = NULL WHERE id = ?", proposalId)
      } else if (unreachable(message) && count < MAX_TRIES) {
        db.run(
          'UPDATE proposals SET error = ? WHERE id = ?',
          'Tempo did not answer. Trying again.',
          proposalId,
        )
      } else {
        db.run(
          "UPDATE proposals SET status = 'failed', error = ? WHERE id = ?",
          unreachable(message)
            ? 'Tempo did not answer after several tries.'
            : message.slice(0, 240),
          proposalId,
        )
      }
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
    if (!body.address || !isAddress(body.address))
      throw new Refusal('The key address is not valid.')
    return {
      name: text(body.name, 24),
      address: body.address,
      credentialId: text(body.credentialId, 512),
      publicKey: text(body.publicKey, 512),
      kind: body.kind === 'local' ? 'local' : 'passkey',
    }
  }

  function addMember(potId: string, member: NewMember, status: Member['status']) {
    db.run(
      'INSERT INTO members (pot_id, address, name, weight, status, kind, credential_id, public_key, joined_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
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

  // The bot can only ask. A request it makes carries the pot's own address as
  // its author and the name of the person who asked in the chat.
  const bot = options.bot
    ? createBot(db, options.bot, {
        view,
        request: (potId, body, asker) => {
          const row = potRow(potId)
          return propose(row, body, row.address ?? ('0x' as Address), asker)
        },
      })
    : null

  const api = new Hono()

  api.onError((error, c) => {
    if (error instanceof Refusal) return c.json({ error: error.message }, error.status)
    console.error(error)
    const details = (error as { details?: string }).details
    return c.json({ error: details ?? 'Something went wrong on the server.' }, 500)
  })

  // Opens a lobby. The pot has no address until the lobby closes.
  api.post('/pots', async (c) => {
    limit(
      `create:${c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'local'}`,
      40,
      3_600_000,
    )
    const body = await c.req.json()
    const potId = id(10)
    const creatorToken = id(24)
    db.run(
      "INSERT INTO pots (id, name, status, demo, creator_token, threshold, created_at, color, kind) VALUES (?, ?, 'lobby', ?, ?, 1, ?, ?, ?)",
      potId,
      text(body.name, 32),
      body.demo ? 1 : 0,
      creatorToken,
      Date.now(),
      isGlaze(body.color) ? body.color : 'cream',
      body.kind === 'bounty' ? 'bounty' : 'group',
    )
    addMember(potId, newMember(body.member ?? {}), 'active')
    // A pot opened from a chat's setup link lives in that chat.
    if (typeof body.chat === 'string') await bot?.connect(body.chat, potId)
    return c.json({ id: potId, creatorToken })
  })

  api.get('/pots/:id', async (c) => c.json(await view(c.req.param('id'))))

  // The preview of a pot's link, or of a link to one of its requests.
  api.get('/pots/:id/card', async (c) =>
    c.json(cardOf(await view(c.req.param('id')), c.req.query('request'))),
  )

  // Changes the pot's glaze. It is only how the pot looks, so any member may do it.
  api.post('/pots/:id/color', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = await c.req.json()
    if (!isGlaze(body.color)) throw new Refusal('Pick one of the glazes.')
    const member = memberRows(row.id).find(
      (m) => m.status === 'active' && same(m.address, body.by ?? '0x'),
    )
    if (!member) throw new Refusal('Only members can repaint the pot.', 403)
    db.run('UPDATE pots SET color = ? WHERE id = ?', body.color, row.id)
    return c.json(await view(row.id))
  })

  // Joins a lobby, or asks to join a pot that is already open.
  api.post('/pots/:id/members', async (c) => {
    const row = potRow(c.req.param('id'))
    const member = newMember(await c.req.json())
    const members = memberRows(row.id)
    if (members.some((m) => same(m.address, member.address) && m.status !== 'removed'))
      throw new Refusal('This key is already in the pot.', 409)
    if (members.filter((m) => m.status !== 'removed').length >= 48)
      throw new Refusal('The pot is full.', 409)
    db.run('DELETE FROM members WHERE pot_id = ? AND address = ?', row.id, member.address)
    addMember(row.id, member, row.status === 'lobby' ? 'active' : 'pending')
    await bot?.say(
      row.id,
      `${escape(member.name)} ${row.status === 'lobby' ? 'joined the pot.' : 'asked to join the pot.'}`,
    )
    return c.json(await view(row.id))
  })

  // Deletes a pot for every member. Only its creator can. The account stays
  // on Tempo with its money: the app only forgets how to reach it.
  api.post('/pots/:id/delete', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = await c.req.json()
    if (body.creatorToken !== row.creator_token)
      throw new Refusal('Only the person who opened the pot can delete it.', 403)
    await bot?.say(row.id, `“${row.name}” was deleted.`)
    const mine = '(SELECT id FROM proposals WHERE pot_id = ?)'
    db.run(`DELETE FROM approvals WHERE proposal_id IN ${mine}`, row.id)
    db.run(`DELETE FROM chat_posts WHERE proposal_id IN ${mine}`, row.id)
    db.run(
      'DELETE FROM claims WHERE bounty_id IN (SELECT id FROM bounties WHERE pot_id = ?)',
      row.id,
    )
    for (const table of ['proposals', 'bounties', 'members', 'chats'])
      db.run(`DELETE FROM ${table} WHERE pot_id = ?`, row.id)
    db.run('DELETE FROM pots WHERE id = ?', row.id)
    return c.json({ ok: true })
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
    db.run(
      "UPDATE pots SET status = 'open', address = ?, config = ?, threshold = ? WHERE id = ?",
      address,
      JSON.stringify(config),
      threshold,
      row.id,
    )
    for (const owner of owners)
      db.run(
        'UPDATE members SET weight = ? WHERE pot_id = ? AND address = ?',
        owner.weight,
        row.id,
        owner.owner,
      )
    await bot?.say(
      row.id,
      `The pot is open. ${threshold} of you must approve a payment. Put money in, then ask me to pay someone.`,
    )
    return c.json(await view(row.id))
  })

  // Adds test dollars from the tap, which the testnet faucet fills.
  api.post('/pots/:id/fund', async (c) => {
    const row = potRow(c.req.param('id'))
    if (!row.address) throw new Refusal('Close the lobby first.', 409)
    limit(`fund:${row.id}`, 8, 60_000)
    await chain.fund(row.address, tap())
    await bot?.say(row.id, 'Test money went into the pot.')
    balances.delete(row.address)
    return c.json(await view(row.id))
  })

  /** Prepares one request for the members to approve, and returns its id. */
  async function propose(row: PotRow, body: any, by: Address, asker?: string) {
    if (row.status !== 'open' || !row.address || !row.config)
      throw new Refusal('Close the lobby first.', 409)
    limit(`propose:${row.id}`, 30, 600_000)
    const members = memberRows(row.id)
    const saved = JSON.parse(row.config) as chain.SavedConfig
    const owners = ownersOf(row)
    const name = (address: string) =>
      members.find((m) => same(m.address, address))?.name ?? 'someone'

    let kind: Proposal['kind'] = 'config'
    let bounty: BountyRow | null = null
    let claimId: string | null = null
    let detail: PayDetail | ConfigDetail
    let wire: string
    try {
      if (body.kind === 'pay') {
        if (body.bounty) {
          // A bounty's payout takes its amount, currency and payee from the bounty and the claim.
          bounty = db.get(
            "SELECT * FROM bounties WHERE id = ? AND pot_id = ? AND status = 'open'",
            body.bounty,
            row.id,
          ) as BountyRow | null
          const claim = db.get(
            'SELECT * FROM claims WHERE id = ? AND bounty_id = ?',
            body.claim,
            body.bounty,
          ) as ClaimRow | null
          if (!bounty || !claim) throw new Refusal('This bounty or claim is not open.', 404)
          claimId = claim.id
          body.to = claim.address
          body.amount = bounty.amount
          body.token = bounty.token
          body.memo = `Bounty: ${bounty.title}`
        }
        if (!isAddress(body.to ?? '')) throw new Refusal('The recipient address is not valid.')
        if (!/^\d{1,9}(\.\d{1,6})?$/.test(body.amount ?? '') || Number(body.amount) <= 0)
          throw new Refusal('Enter an amount such as 12.50.')
        kind = 'pay'
        const currency = currencies.find((c) => same(c.token, body.token ?? currencies[0]!.token))
        if (!currency) throw new Refusal('The pot does not hold that currency.')
        detail = {
          to: body.to,
          amount: body.amount,
          memo: String(body.memo ?? '').slice(0, 60),
          token: currency.token,
          ...(bounty ? { bounty: bounty.id } : {}),
          ...(asker ? { asker } : {}),
        }
        wire = await chain.preparePayment(row.address, saved, body.to, body.amount, currency.token)
      } else {
        let next: Owner[]
        let threshold = row.threshold
        let summary: string
        if (body.kind === 'add') {
          const pending = members.find(
            (m) => m.status === 'pending' && same(m.address, body.member ?? '0x'),
          )
          if (!pending) throw new Refusal('Nobody with this key asked to join.', 404)
          next = [...owners, { owner: pending.address, weight: 1 }]
          summary = `Add ${pending.name}`
        } else if (body.kind === 'remove') {
          next = owners.filter((o) => !same(o.owner, body.member ?? '0x'))
          if (next.length === owners.length) throw new Refusal('This key is not a member.', 404)
          // Keep the pot usable: the people who stay must still reach the threshold.
          threshold = Math.min(
            threshold,
            next.reduce((sum, o) => sum + o.weight, 0),
          )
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
      throw new Refusal(
        'Tempo could not prepare this. Add money to the pot so it can pay the fee.',
        409,
      )
    }

    const proposalId = id(12)
    if (bounty)
      db.run(
        "UPDATE bounties SET status = 'paying', proposal_id = ?, claim_id = ? WHERE id = ?",
        proposalId,
        claimId,
        bounty.id,
      )
    db.run(
      "INSERT INTO proposals (id, pot_id, kind, detail, wire, status, by, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
      proposalId,
      row.id,
      kind,
      JSON.stringify(detail),
      wire,
      by,
      Date.now(),
    )
    return proposalId
  }

  // A member asks the group for a payment or a change. It shows in the pot's chat too.
  api.post('/pots/:id/proposals', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = await c.req.json()
    const by = active(row.id).find((m) => same(m.address, body.by ?? '0x'))
    if (!by) throw new Refusal('Only members can propose.', 403)
    // The request is made first: with no bot, `bot?.show(...)` would not run its argument.
    const proposalId = await propose(row, body, by.address)
    await bot?.show(proposalId)
    return c.json(await view(row.id))
  })

  // Records one member's approval and submits once the threshold is reached.
  api.post('/proposals/:id/approvals', async (c) => {
    const proposal = db.get(
      'SELECT * FROM proposals WHERE id = ?',
      c.req.param('id'),
    ) as ProposalRow | null
    if (!proposal) throw new Refusal('No such proposal.', 404)
    if (proposal.status !== 'open') throw new Refusal('This proposal is closed.', 409)
    const body = await c.req.json()
    const row = potRow(proposal.pot_id)
    const owner = ownersOf(row).find((o) => same(o.owner, body.address ?? '0x'))
    if (!owner) throw new Refusal('Only members can approve.', 403)
    if (typeof body.signature !== 'string' || !body.signature.startsWith('0x'))
      throw new Refusal('The approval is not valid.')
    db.run(
      'INSERT OR IGNORE INTO approvals (proposal_id, address, signature) VALUES (?, ?, ?)',
      proposal.id,
      owner.owner,
      body.signature,
    )
    await settle(proposal.id)
    await bot?.show(proposal.id)
    return c.json(await view(row.id))
  })

  // What Tempo recorded for a landed proposal. A mined transaction does not
  // change, so each one is read from Tempo once.
  api.get('/proposals/:id/receipt', async (c) => {
    const proposal = db.get(
      'SELECT * FROM proposals WHERE id = ?',
      c.req.param('id'),
    ) as ProposalRow | null
    if (!proposal?.tx_hash) throw new Refusal('This proposal has no transaction.', 404)
    let receipt = receipts.get(proposal.tx_hash)
    if (!receipt) {
      receipt = (await chain.receipt(proposal.tx_hash)) ?? undefined
      if (!receipt) throw new Refusal('Tempo does not have this transaction yet.', 404)
      receipts.set(proposal.tx_hash, receipt)
    }
    return c.json(receipt)
  })

  // A proposer can withdraw an open proposal.
  api.post('/proposals/:id/cancel', async (c) => {
    const body = await c.req.json()
    const proposal = db.get(
      'SELECT * FROM proposals WHERE id = ?',
      c.req.param('id'),
    ) as ProposalRow | null
    if (!proposal) throw new Refusal('No such proposal.', 404)
    if (!same(proposal.by, body.by ?? '0x')) throw new Refusal('Only the proposer can cancel.', 403)
    db.run(
      "UPDATE proposals SET status = 'void', error = 'Cancelled.' WHERE id = ? AND status = 'open'",
      proposal.id,
    )
    await bot?.show(proposal.id)
    return c.json(await view(proposal.pot_id))
  })

  // Posts a bounty. It moves no money: the payout still needs the members' approval.
  api.post('/pots/:id/bounties', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = await c.req.json()
    if (row.status !== 'open') throw new Refusal('Close the lobby first.', 409)
    const by = active(row.id).find((m) => same(m.address, body.by ?? '0x'))
    if (!by) throw new Refusal('Only members can post a bounty.', 403)
    limit(`bounty:${row.id}`, 30, 600_000)
    const currency = currencies.find((c) => same(c.token, body.token ?? currencies[0]!.token))
    if (!currency) throw new Refusal('The pot does not hold that currency.')
    db.run(
      "INSERT INTO bounties (id, pot_id, title, link, amount, token, status, by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)",
      id(10),
      row.id,
      text(body.title, 80),
      link(body.link, false),
      amountOf(body.amount),
      currency.token,
      by.address,
      Date.now(),
    )
    await bot?.say(
      row.id,
      `New bounty: <b>${escape(text(body.title, 80))}</b>, $${amountOf(body.amount)}.`,
    )
    return c.json(await view(row.id))
  })

  // Claims a bounty. Anyone with the link can, so it is limited and checked.
  api.post('/bounties/:id/claims', async (c) => {
    const bounty = db.get(
      'SELECT * FROM bounties WHERE id = ?',
      c.req.param('id'),
    ) as BountyRow | null
    if (!bounty) throw new Refusal('No such bounty.', 404)
    if (bounty.status !== 'open') throw new Refusal('This bounty is not open.', 409)
    limit(`claim:${bounty.pot_id}`, 20, 600_000)
    const body = await c.req.json()
    if (!isAddress(body.address ?? '')) throw new Refusal('The address to pay is not valid.')
    const claims = db.all('SELECT address FROM claims WHERE bounty_id = ?', bounty.id) as {
      address: string
    }[]
    if (claims.length >= 30) throw new Refusal('This bounty has enough claims.', 409)
    db.run(
      'INSERT INTO claims (id, bounty_id, name, address, link, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id(10),
      bounty.id,
      text(body.name, 24),
      body.address,
      link(body.link, true),
      Date.now(),
    )
    await bot?.say(
      bounty.pot_id,
      `${escape(text(body.name, 24))} claimed <b>${escape(bounty.title)}</b>.`,
    )
    return c.json(await view(bounty.pot_id))
  })

  // Closes a bounty that will not be paid.
  api.post('/bounties/:id/close', async (c) => {
    const bounty = db.get(
      'SELECT * FROM bounties WHERE id = ?',
      c.req.param('id'),
    ) as BountyRow | null
    if (!bounty) throw new Refusal('No such bounty.', 404)
    const body = await c.req.json()
    if (!active(bounty.pot_id).some((m) => same(m.address, body.by ?? '0x')))
      throw new Refusal('Only members can close a bounty.', 403)
    db.run("UPDATE bounties SET status = 'closed' WHERE id = ? AND status = 'open'", bounty.id)
    return c.json(await view(bounty.pot_id))
  })

  // The chat a setup link was made for, so the web app can say whose pot it is.
  api.get('/chats/:token', (c) => {
    const invite = bot?.invite(c.req.param('token'))
    if (!invite) throw new Refusal('This link is old. Send /pot in the chat for a new one.', 404)
    return c.json({ title: invite.title })
  })

  // Puts a pot that already exists into a chat. Any member can.
  api.post('/pots/:id/chat', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = await c.req.json()
    if (!active(row.id).some((m) => same(m.address, body.by ?? '0x')))
      throw new Refusal('Only members can put the pot in a chat.', 403)
    if (!(await bot?.connect(String(body.chat ?? ''), row.id)))
      throw new Refusal('This link is old. Send /pot in the chat for a new one.', 404)
    return c.json(await view(row.id))
  })

  const setting = (key: string) =>
    (db.get('SELECT value FROM settings WHERE key = ?', key) as { value: string } | null)?.value

  // The key of the tap. It is made at first use and holds only test money.
  const tap = () => {
    db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', 'tap', chain.newTap())
    return setting('tap') as `0x${string}`
  }

  // The bot's name, so the web app can say how to add it to a chat.
  api.get('/telegram', (c) => c.json({ username: (bot && setting('bot')) || null }))

  // Telegram calls this for each message the bot can see.
  api.post('/telegram/hook', async (c) => {
    if (!bot || c.req.header('x-telegram-bot-api-secret-token') !== options.bot!.secret)
      throw new Refusal('Not for you.', 403)
    // Telegram sends an update again if it gets an error, so every failure is swallowed here.
    await bot
      .update(await c.req.json(), setting('bot') ?? '')
      .catch((error) => console.error(error))
    return c.json({ ok: true })
  })

  // Run once after a deploy: points Telegram at this server.
  api.post('/telegram/setup', async (c) => {
    if (!bot || c.req.header('x-pot-secret') !== options.bot!.secret)
      throw new Refusal('Not for you.', 403)
    const username = await options.bot!.telegram.setup(
      `${options.bot!.origin}/api/telegram/hook`,
      options.bot!.secret,
    )
    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', 'bot', username)
    return c.json({ username })
  })

  // Finds the public key and pots of a passkey, so a member can sign in on a new device.
  api.get('/credentials/:id', (c) => {
    const rows = db.all(
      "SELECT m.address, m.public_key, m.name, p.id, p.name AS pot FROM members m JOIN pots p ON p.id = m.pot_id WHERE m.credential_id = ? AND m.status != 'removed'",
      c.req.param('id'),
    ) as { address: Address; public_key: string; name: string; id: string; pot: string }[]
    if (!rows.length) throw new Refusal('This passkey is not in any pot.', 404)
    return c.json({
      address: rows[0]!.address,
      publicKey: rows[0]!.public_key,
      name: rows[0]!.name,
      pots: rows.map((r) => ({ id: r.id, name: r.pot })),
    })
  })

  return api
}
