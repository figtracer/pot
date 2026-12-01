// The pot server: a mailbox between members. It stores each pot's
// configuration, which Tempo keeps only as a hash, and carries prepared
// requests and approvals between devices. It never holds a member key.
//
// This module is the whole API. It runs on any SQLite store that offers the
// three calls in `Db`: Bun's in `index.ts`, a Durable Object's in `worker.ts`.

import { type Context, Hono, type Next } from 'hono'
import { getAddress, isAddress, isAddressEqual, toHex } from 'viem'
import { currencies, isGlaze } from '../shared/money'
import { signInHash } from '../shared/signin'
import type {
  Address,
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
    public_key TEXT NOT NULL, joined_at INTEGER NOT NULL, token TEXT,
    PRIMARY KEY (pot_id, address)
  );
  CREATE INDEX IF NOT EXISTS members_credential ON members (credential_id);
  CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY, pot_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL,
    wire TEXT NOT NULL, status TEXT NOT NULL, by TEXT NOT NULL, tx_hash TEXT, error TEXT,
    created_at INTEGER NOT NULL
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
}
type MemberRow = Member & {
  pot_id: string
  credential_id: string
  public_key: string
  // The member's secret, which no view carries. It is null until the member's key signs in:
  // the server makes it then, and gives it only against a signature of the key.
  token: string | null
}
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
    public status: 400 | 403 | 404 | 409 | 413 | 429 = 400,
    /** What the web client can act on. `token` means: prove the key, then send this again. */
    public code?: 'token',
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

/** Whether two values are the same address. A value from a request can be anything. */
const same = (a: unknown, b: unknown) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  isAddress(a, { strict: false }) &&
  isAddress(b, { strict: false }) &&
  isAddressEqual(a, b)

const plain = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The largest body a route reads. A request to join is the longest real one, at about 1 KB. */
const MAX_BODY = 64 * 1024

/** How many people can wait to join an open pot at one time. The members clear the queue. */
const MAX_PENDING = 8

/** How long a sign-in challenge can be answered. A passkey prompt takes seconds. */
const CHALLENGE_MS = 5 * 60_000

/** What the routes share: the JSON object that a request carried. */
type Env = { Variables: { body: Record<string, any> } }

/** The address a request came from, as the host in front of the server reports it. */
const caller = (c: Context) =>
  c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'local'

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
  // Stores made before pots had a colour, or members a token, gain the column here. Nothing
  // reads `kind` now, nor the `bounties` and `claims` tables that an old store can hold: pots
  // once had bounties.
  for (const column of [
    "pots ADD COLUMN color TEXT NOT NULL DEFAULT 'cream'",
    "pots ADD COLUMN kind TEXT NOT NULL DEFAULT 'group'",
    'members ADD COLUMN token TEXT',
  ]) {
    try {
      db.run(`ALTER TABLE ${column}`)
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

  /**
   * The member that a request acts as. `by` only names the member, and every address is
   * public, so the request also carries the token that the server gave to that member's
   * device. It is `memberToken` in the body: `token` is the currency of a request to pay.
   */
  function actor(potId: string, body: Record<string, any>, refusal: string) {
    const member = active(potId).find((m) => same(m.address, body.by))
    if (!member) throw new Refusal(refusal, 403)
    // A member whose key has not signed in yet has no token, and then nothing matches.
    if (!member.token || body.memberToken !== member.token)
      throw new Refusal('Prove that this is you, then try again.', 403, 'token')
    return member
  }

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

  async function view(potId: string): Promise<Pot> {
    const row = potRow(potId)
    // Every open request shows, however old, so the members can always approve it. Of the
    // closed ones, the newest 40 are enough.
    const proposals = db.all(
      `SELECT * FROM proposals WHERE pot_id = ? AND (status = 'open' OR id IN (
         SELECT id FROM proposals WHERE pot_id = ? AND status != 'open'
         ORDER BY created_at DESC LIMIT 40
       )) ORDER BY created_at DESC`,
      potId,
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
  // What the owners sign for each proposal. A prepared request does not change.
  const digests = new Map<string, `0x${string}`>()

  // A submission can fail because Tempo's node did not answer, which says
  // nothing about the request. Such a proposal stays open and is tried again.
  // The hash of each try is kept: the try that landed need not be the last one.
  const tries = new Map<string, { count: number; at: number; hashes: string[] }>()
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

    /** Closes the proposal with what Tempo recorded for its transaction. */
    const close = (hash: string | null, ok: boolean) => {
      balances.delete(row.address!)
      if (!ok)
        return db.run(
          "UPDATE proposals SET status = 'failed', tx_hash = ?, error = ? WHERE id = ?",
          hash,
          'The transaction reverted. Check the balance.',
          proposalId,
        )
      if (proposal.kind === 'config') applyUpdate(row, JSON.parse(proposal.detail))
      db.run(
        "UPDATE proposals SET status = 'sent', tx_hash = ?, error = NULL WHERE id = ?",
        hash,
        proposalId,
      )
    }

    sending.add(proposalId)
    try {
      const { hash, ok } = await (options.submit ?? chain.submit)(
        row.address!,
        JSON.parse(row.config!),
        proposal.wire,
        signatures,
      )
      close(hash, ok)
    } catch (error) {
      const message =
        (error as { shortMessage?: string; details?: string }).details ?? String(error)
      const hash = (error as { hash?: string }).hash
      const before = tries.get(proposalId)
      const count = (before?.count ?? 0) + 1
      const hashes = [...new Set([...(before?.hashes ?? []), ...(hash ? [hash] : [])])]
      tries.set(proposalId, { count, at: Date.now(), hashes })
      const again = () =>
        db.run(
          'UPDATE proposals SET error = ? WHERE id = ?',
          'Tempo did not answer. Trying again.',
          proposalId,
        )
      if (count > 1 && landed(message)) {
        // An earlier try got through and only its answer was lost. Tempo's record of that
        // try says how it ended: a transaction that reverted uses its nonce too.
        const records = await Promise.all(hashes.map((h) => chain.receipt(h).catch(() => null)))
        const record = records.find((r) => r !== null)
        if (record) close(record.hash, record.ok)
        else if (count < MAX_TRIES) again()
        // With no record after every try, the likely case stands: it landed and it worked.
        else close(hash ?? null, true)
      } else if (unreachable(message) && count < MAX_TRIES) again()
      else {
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
    if (++hit.count > max) {
      const minutes = Math.ceil((hit.at + windowMs - now) / 60_000)
      const wait = minutes > 1 ? `${minutes} minutes` : 'a minute'
      throw new Refusal(`Too many requests. Try again in ${wait}.`, 429)
    }
  }

  function newMember(body: Partial<NewMember>): NewMember {
    if (typeof body.address !== 'string' || !isAddress(body.address))
      throw new Refusal('The key address is not valid.')
    return {
      name: text(body.name, 24),
      // One form for every stored address, so the same key is always the same row.
      address: getAddress(body.address),
      credentialId: text(body.credentialId, 512),
      publicKey: text(body.publicKey, 512),
      kind: body.kind === 'local' ? 'local' : 'passkey',
    }
  }

  // A new member has no token. A request to join proves no key, so it is given none.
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

  const api = new Hono<Env>()

  api.onError((error, c) => {
    if (error instanceof Refusal)
      return c.json({ error: error.message, code: error.code }, error.status)
    // The log keeps the cause. The caller gets none of it: an error from Tempo's node can
    // carry a whole page and the address of this server.
    console.error(error)
    return c.json({ error: 'Something went wrong on the server.' }, 500)
  })

  // Reads the body of every request a person can post, so each route gets a JSON object or
  // the caller gets a refusal. The Telegram routes are not here: they prove a secret first,
  // the hook must answer Telegram whatever it sends, and the setup call has no body.
  async function readBody(c: Context<Env>, next: Next) {
    if (c.req.method !== 'POST') return next()
    // The length a caller states is checked first, so a large body is not read at all.
    const stated = Number(c.req.header('content-length') ?? 0)
    const sent = stated > MAX_BODY ? '' : await c.req.text()
    if (stated > MAX_BODY || sent.length > MAX_BODY)
      throw new Refusal('The request is too large.', 413)
    let body: unknown
    try {
      body = JSON.parse(sent)
    } catch {
      // Text that is not JSON gets the same answer as JSON that is not an object.
    }
    if (!plain(body)) throw new Refusal('Send a JSON object.')
    c.set('body', body)
    return next()
  }
  api.use('/pots/*', readBody)
  api.use('/proposals/*', readBody)
  api.use('/challenge', readBody)
  api.use('/tokens', readBody)

  // Opens a lobby. The pot has no address until the lobby closes.
  api.post('/pots', async (c) => {
    limit(`create:${caller(c)}`, 40, 3_600_000)
    const body = c.get('body')
    // Both are checked before anything is stored, so a refused request leaves no pot.
    const name = text(body.name, 32)
    const member = newMember(body.member ?? {})
    const potId = id(10)
    const creatorToken = id(24)
    db.run(
      "INSERT INTO pots (id, name, status, demo, creator_token, threshold, created_at, color) VALUES (?, ?, 'lobby', ?, ?, 1, ?, ?)",
      potId,
      name,
      body.demo ? 1 : 0,
      creatorToken,
      Date.now(),
      isGlaze(body.color) ? body.color : 'cream',
    )
    addMember(potId, member, 'active')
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
    const body = c.get('body')
    if (!isGlaze(body.color)) throw new Refusal('Pick one of the glazes.')
    actor(row.id, body, 'Only members can repaint the pot.')
    db.run('UPDATE pots SET color = ? WHERE id = ?', body.color, row.id)
    return c.json(await view(row.id))
  })

  // Joins a lobby, or asks to join a pot that is already open.
  api.post('/pots/:id/members', async (c) => {
    const row = potRow(c.req.param('id'))
    const member = newMember(c.get('body'))
    const members = memberRows(row.id)
    const before = members.filter((m) => same(m.address, member.address))
    if (before.some((m) => m.status !== 'removed'))
      throw new Refusal('This key is already in the pot.', 409)
    if (members.filter((m) => m.status !== 'removed').length >= 48)
      throw new Refusal('The pot is full.', 409)
    if (row.status === 'open') {
      // Anyone with the link can ask, so the queue is short and one caller cannot fill many.
      if (members.filter((m) => m.status === 'pending').length >= MAX_PENDING)
        throw new Refusal(
          'Too many people are waiting to join. A member must add or turn down one of them first.',
          409,
        )
      limit(`join:${caller(c)}`, 20, 600_000)
    }
    // A removed member who asks again takes the place of the old row. An old store can hold
    // the address in another case, so the row goes by the text it was stored with.
    for (const old of before)
      db.run('DELETE FROM members WHERE pot_id = ? AND address = ?', row.id, old.address)
    addMember(row.id, member, row.status === 'lobby' ? 'active' : 'pending')
    await bot?.say(
      row.id,
      `${escape(member.name)} ${row.status === 'lobby' ? 'joined the pot.' : 'asked to join the pot.'}`,
    )
    return c.json(await view(row.id))
  })

  // Turns down a request to join an open pot. Any member can, so the queue never stays full.
  api.post('/pots/:id/members/reject', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    actor(row.id, body, 'Only members can turn down a request to join.')
    const members = memberRows(row.id)
    const pending = members.find((m) => m.status === 'pending' && same(m.address, body.member))
    if (!pending) throw new Refusal('Nobody with this key asked to join.', 404)
    db.run(
      "DELETE FROM members WHERE pot_id = ? AND address = ? AND status = 'pending'",
      row.id,
      pending.address,
    )
    // A request to add this person must not land now: the pot would gain an owner it does
    // not list as a member.
    const adds = (
      db.all(
        "SELECT * FROM proposals WHERE pot_id = ? AND kind = 'config' AND status = 'open'",
        row.id,
      ) as ProposalRow[]
    ).filter((p) =>
      (JSON.parse(p.detail) as ConfigDetail).owners.some((o) => same(o.owner, pending.address)),
    )
    for (const p of adds) {
      db.run(
        "UPDATE proposals SET status = 'void', error = 'The request to join was turned down.' WHERE id = ?",
        p.id,
      )
      await bot?.show(p.id)
    }
    return c.json(await view(row.id))
  })

  // Deletes a pot for every member. Only its creator can, and only while the pot holds no
  // money: the stored configuration is the one way to reach the account, since Tempo keeps
  // just its hash. A demo pot holds test money, so it can go at any time.
  api.post('/pots/:id/delete', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    if (body.creatorToken !== row.creator_token)
      throw new Refusal('Only the person who opened the pot can delete it.', 403)
    if (row.address && !row.demo) {
      // Read the balance again, not from the short cache.
      balances.delete(row.address)
      const held = await balancesOf(row.address)
      if (!held)
        throw new Refusal('Tempo did not answer, so the balance is not known. Try again.', 409)
      const total = held.reduce((sum, b) => sum + BigInt(b.amount), 0n)
      if (total > 0n)
        throw new Refusal(
          `This pot still holds $${(Number(total) / 1e6).toFixed(2)}. Pay it out first, then delete it.`,
          409,
        )
    }
    await bot?.say(row.id, `“${escape(row.name)}” was deleted.`)
    const mine = '(SELECT id FROM proposals WHERE pot_id = ?)'
    db.run(`DELETE FROM approvals WHERE proposal_id IN ${mine}`, row.id)
    db.run(`DELETE FROM chat_posts WHERE proposal_id IN ${mine}`, row.id)
    for (const table of ['proposals', 'members', 'chats'])
      db.run(`DELETE FROM ${table} WHERE pot_id = ?`, row.id)
    db.run('DELETE FROM pots WHERE id = ?', row.id)
    return c.json({ ok: true })
  })

  // Closes the lobby. The address is derived from the members, and nothing is sent.
  api.post('/pots/:id/seal', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    if (row.status !== 'lobby') throw new Refusal('The lobby is already closed.', 409)
    if (body.creatorToken !== row.creator_token)
      throw new Refusal('Only the person who opened the lobby can close it.', 403)
    if (body.weights !== undefined && !plain(body.weights))
      throw new Refusal('Send the weights as an object: a weight for each key address.')
    // A weight counts whatever the case of its address. A member with none has weight 1.
    const weights = Object.entries(body.weights ?? {})
    const owners = active(row.id).map((m) => ({
      owner: m.address,
      weight: Number(weights.find(([address]) => same(address, m.address))?.[1] ?? 1),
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
    // Test money is for the solo demo. A real pot takes money that people send to its address.
    if (!row.demo)
      throw new Refusal("Only a demo pot takes test money. Send money to the pot's address.", 403)
    if (!row.address) throw new Refusal('Close the lobby first.', 409)
    limit(`fund:${row.id}`, 8, 60_000)
    if (!(await chain.fund(row.address, tap())))
      throw new Refusal('The test money did not arrive. Try again.', 409)
    await bot?.say(row.id, 'Test money went into the pot.')
    balances.delete(row.address)
    return c.json(await view(row.id))
  })

  /** Prepares one request for the members to approve, and returns its id. */
  async function propose(row: PotRow, body: any, by: Address, asker?: string) {
    if (row.status !== 'open' || !row.address || !row.config)
      throw new Refusal('Close the lobby first.', 409)
    const address = row.address
    const members = memberRows(row.id)
    const saved = JSON.parse(row.config) as chain.SavedConfig
    const owners = ownersOf(row)
    const name = (address: string) =>
      members.find((m) => same(m.address, address))?.name ?? 'someone'

    // Each field is checked here, before Tempo is asked, so a wrong request gets an answer
    // that names the field and not the one about the fee.
    let kind: Proposal['kind'] = 'config'
    let detail: PayDetail | ConfigDetail
    let prepare: () => Promise<string>
    if (body.kind === 'pay') {
      const { to, amount } = body
      if (typeof to !== 'string' || !isAddress(to))
        throw new Refusal('The recipient address is not valid.')
      if (typeof amount !== 'string') throw new Refusal('Send the amount as text, such as "12.50".')
      if (!/^\d{1,9}(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0)
        throw new Refusal('Enter an amount such as 12.50.')
      const token = body.token ?? currencies[0]!.token
      if (typeof token !== 'string') throw new Refusal('The currency address is not valid.')
      const currency = currencies.find((c) => same(c.token, token))
      if (!currency) throw new Refusal('The pot does not hold that currency.')
      kind = 'pay'
      detail = {
        to,
        amount,
        memo: String(body.memo ?? '').slice(0, 60),
        token: currency.token,
        ...(asker ? { asker } : {}),
      }
      prepare = () => chain.preparePayment(address, saved, to, amount, currency.token)
    } else {
      let next: Owner[]
      let threshold = row.threshold
      let summary: string
      if (body.kind === 'add' || body.kind === 'remove') {
        const { member } = body
        if (typeof member !== 'string' || !isAddress(member, { strict: false }))
          throw new Refusal('The member address is not valid.')
        if (body.kind === 'add') {
          const pending = members.find((m) => m.status === 'pending' && same(m.address, member))
          if (!pending) throw new Refusal('Nobody with this key asked to join.', 404)
          next = [...owners, { owner: pending.address, weight: 1 }]
          summary = `Add ${pending.name}`
        } else {
          next = owners.filter((o) => !same(o.owner, member))
          if (next.length === owners.length) throw new Refusal('This key is not a member.', 404)
          // Keep the pot usable: the people who stay must still reach the threshold.
          threshold = Math.min(
            threshold,
            next.reduce((sum, o) => sum + o.weight, 0),
          )
          summary = `Remove ${name(member)}`
        }
      } else if (body.kind === 'threshold') {
        next = owners
        threshold = Number(body.threshold)
        if (threshold === row.threshold) throw new Refusal('That is the current threshold.')
        summary = `Change approvals needed to ${threshold}`
      } else throw new Refusal('Unknown proposal kind.')
      check(next, threshold)
      detail = { owners: next, threshold, summary }
      prepare = () => chain.prepareUpdate(address, saved, { owners: next, threshold })
    }

    // Only a request that passed every check counts, and each member has their own count:
    // nobody can use up the turns of the others with requests that were never valid.
    limit(`propose:${row.id}:${by.toLowerCase()}`, 30, 600_000)
    const wire = await prepare().catch((error) => {
      console.error(error)
      throw new Refusal(
        'Tempo could not prepare this. Add money to the pot so it can pay the fee.',
        409,
      )
    })

    const proposalId = id(12)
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
    const body = c.get('body')
    const by = actor(row.id, body, 'Only members can propose.')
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
    const body = c.get('body')
    const row = potRow(proposal.pot_id)
    const owner = ownersOf(row).find((o) => same(o.owner, body.address))
    if (!owner) throw new Refusal('Only members can approve.', 403)
    if (typeof body.signature !== 'string' || !body.signature.startsWith('0x'))
      throw new Refusal('The approval is not valid.')
    // An approval is kept only when it is this owner's signature of this request. Anything
    // else would take the owner's place in the store and fail later, at Tempo.
    let digest = digests.get(proposal.id)
    if (!digest) {
      digest = await chain.approvalDigest(proposal.wire).catch((error) => {
        console.error(error)
        throw new Refusal(
          'Tempo did not answer, so the approval could not be checked. Try again.',
          409,
        )
      })
      digests.set(proposal.id, digest)
    }
    if (!chain.signedBy(digest, owner.owner, body.signature))
      throw new Refusal('This is not the approval of this member for this request.', 403)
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
    const body = c.get('body')
    const proposal = db.get(
      'SELECT * FROM proposals WHERE id = ?',
      c.req.param('id'),
    ) as ProposalRow | null
    if (!proposal) throw new Refusal('No such proposal.', 404)
    if (!same(proposal.by, body.by)) throw new Refusal('Only the proposer can cancel.', 403)
    actor(proposal.pot_id, body, 'Only the proposer can cancel.')
    db.run(
      "UPDATE proposals SET status = 'void', error = 'Cancelled.' WHERE id = ? AND status = 'open'",
      proposal.id,
    )
    await bot?.show(proposal.id)
    return c.json(await view(proposal.pot_id))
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
    const body = c.get('body')
    actor(row.id, body, 'Only members can put the pot in a chat.')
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

  // A member's device gets its tokens here and nowhere else: it proves the key. Each
  // challenge is for one address, lasts five minutes and is answered once.
  const challenges = new Map<string, { address: string; at: number }>()

  api.post('/challenge', (c) => {
    limit(`challenge:${caller(c)}`, 30, 600_000)
    const { address } = c.get('body')
    if (typeof address !== 'string' || !isAddress(address, { strict: false }))
      throw new Refusal('The key address is not valid.')
    // The oldest challenges are first, so the ones that ran out leave from the front.
    for (const [challenge, issued] of challenges) {
      if (Date.now() - issued.at < CHALLENGE_MS) break
      challenges.delete(challenge)
    }
    const challenge = toHex(crypto.getRandomValues(new Uint8Array(32)))
    challenges.set(challenge, { address, at: Date.now() })
    return c.json({ challenge })
  })

  // Gives a key the tokens of its pots, for its signature of the sign-in hash of a challenge.
  api.post('/tokens', (c) => {
    limit(`tokens:${caller(c)}`, 30, 600_000)
    const { address, challenge, signature } = c.get('body')
    const issued = typeof challenge === 'string' ? challenges.get(challenge) : undefined
    // Any answer uses the challenge up, right or wrong.
    if (issued) challenges.delete(challenge)
    if (!issued || !same(issued.address, address) || Date.now() - issued.at >= CHALLENGE_MS)
      throw new Refusal('This sign-in ran out. Try again.', 403)
    if (
      typeof signature !== 'string' ||
      !chain.signedBy(signInHash(challenge), getAddress(address), signature)
    )
      throw new Refusal('This is not the signature of this key.', 403)
    const rows = db.all(
      "SELECT pot_id, address, token FROM members WHERE lower(address) = ? AND status != 'removed'",
      address.toLowerCase(),
    ) as Pick<MemberRow, 'pot_id' | 'address' | 'token'>[]
    const tokens: Record<string, string> = {}
    for (const row of rows) {
      // The token of a member is made at the first proof of the member's key.
      const token = row.token ?? id(24)
      if (!row.token)
        db.run(
          'UPDATE members SET token = ? WHERE pot_id = ? AND address = ?',
          token,
          row.pot_id,
          row.address,
        )
      tokens[row.pot_id] = token
    }
    return c.json({ tokens })
  })

  return api
}
