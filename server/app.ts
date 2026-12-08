// The pot server: a mailbox between members. It stores each pot's
// configuration, which Tempo keeps only as a hash, and carries prepared
// requests and approvals between devices. It never holds a member key.
//
// This module is the whole API. It runs on any SQLite store that offers the
// three calls in `Db`: Bun's in `index.ts`, a Durable Object's in `worker.ts`.

import { type Context, Hono, type Next } from 'hono'
import {
  formatUnits,
  getAddress,
  isAddress,
  isAddressEqual,
  parseUnits,
  toHex,
  zeroAddress,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { cash, DAY, durations, periods } from '../shared/agents'
import { currenciesOn, decimals, isGlaze } from '../shared/money'
import { isNetwork, type Network } from '../shared/network'
import { signInHash } from '../shared/signin'
import type {
  Address,
  Agent,
  BoostDetail,
  BudgetDetail,
  ConfigDetail,
  Member,
  NewMember,
  Owner,
  PayDetail,
  Pot,
  Proposal,
  Receipt,
  RevokeDetail,
} from '../shared/types'
import { type BotOptions, createBot } from './bot'
import { cardOf } from './card'
import * as chain from './chain'
import { fortuneTeller } from './mpp'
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
    kind TEXT NOT NULL DEFAULT 'group', network TEXT NOT NULL DEFAULT 'testnet'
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
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY, pot_id TEXT NOT NULL, kind TEXT NOT NULL, parent TEXT,
    name TEXT NOT NULL, key TEXT, status TEXT NOT NULL, token TEXT NOT NULL, amount TEXT NOT NULL,
    period INTEGER NOT NULL, days INTEGER NOT NULL, expiry INTEGER, code TEXT, reason TEXT,
    by TEXT NOT NULL, proposal_id TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agents_pot ON agents (pot_id);
  CREATE INDEX IF NOT EXISTS agents_key ON agents (key);
  CREATE UNIQUE INDEX IF NOT EXISTS agents_code ON agents (code);
  CREATE TABLE IF NOT EXISTS mpp_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER);
`

type PotRow = {
  id: string
  name: string
  status: Pot['status']
  demo: number
  network: Network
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
/**
 * An agent of a pot, or one of its boosts. A budget row is the agent: `by` is the member who
 * made its pairing link, and `code` that link's secret until the agent pairs. A boost row has
 * the agent as its `parent` and the agent's own key as its `by`.
 */
type AgentRow = {
  id: string
  pot_id: string
  kind: 'budget' | 'boost'
  parent: string | null
  name: string
  key: Address | null
  status: Agent['status']
  token: Address
  amount: string
  period: number
  days: number
  expiry: number | null
  code: string | null
  reason: string | null
  by: Address
  proposal_id: string | null
  created_at: number
}

class Refusal extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 | 413 | 429 | 503 = 400,
    /**
     * What the web client can act on. `token` means: prove the key, then send this again.
     * `taken` means: the key has a place in the pot already, and a proof of the key takes it.
     */
    public code?: 'token' | 'taken',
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

// Characters that draw nothing: format and control characters, which hold the zero-width and
// the bidi ones, every kind of space, the blank fillers and the variation selectors.
const UNSEEN =
  /[\p{Cf}\p{Cc}\p{Z}\u034F\u115F\u1160\u2800\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu

/** A name that a person can read. One made of unseen characters would pass as no name. */
const named = (value: unknown, max: number) => {
  const given = text(value, max)
  if (!given.replace(UNSEEN, '')) throw new Refusal('Give a name that can be seen.')
  return given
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

/** How many open requests a pot can hold, so its view stays small. */
const MAX_OPEN = 40

/** How many addresses under one credential id a sign-in checks. A passkey has one. */
const MAX_SIGN_IN_KEYS = 16

/** How long a pairing link can be answered. The member who made it waits at the screen. */
const PAIRING_MS = 30 * 60_000

/** How many agents a pot can have that are not revoked, so its view stays small. */
const MAX_AGENTS = 8

/** How long a boost key lasts, in seconds. It is for one need, not a second budget. */
const BOOST_SECONDS = DAY

/** How many times its budget an agent can ask for at once. */
const ASK_FACTOR = 10n

/** How many asks of one agent can wait for the members at one time. */
const MAX_ASKS = 3

/** A signature of a secp256k1 key: r, s and v. An agent's key is of this type. */
const SECP256K1_SIGNATURE = /^0x[0-9a-f]{130}$/i

/**
 * An amount of dollars as a request sends it: text with at most six decimals, such as "12.50".
 * Text is exact, where a number in JSON could lose a cent.
 */
function amountOf(value: unknown) {
  if (typeof value !== 'string') throw new Refusal('Send the amount as text, such as "12.50".')
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(value) || Number(value) <= 0)
    throw new Refusal('Enter an amount such as 12.50.')
  return value
}

/** What the routes share: the JSON object that a request carried. */
type Env = { Variables: { body: Record<string, any> } }

/** The address a request came from, as the host in front of the server reports it. */
const caller = (c: Context) =>
  c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'local'

/**
 * Counts requests by key, and refuses the ones past `max` in a window. A public demo needs a
 * little protection against scripted floods. A window that has passed is of no use, so those
 * leave when the map reaches `full` entries: it stays small with no timer.
 */
export function limiter(full = 2048) {
  const hits = new Map<string, { until: number; count: number }>()
  function limit(key: string, max: number, windowMs: number) {
    const now = Date.now()
    const hit = hits.get(key)
    if (!hit || now > hit.until) {
      if (hits.size >= full) for (const [old, { until }] of hits) if (now > until) hits.delete(old)
      return void hits.set(key, { until: now + windowMs, count: 1 })
    }
    if (++hit.count > max) {
      const minutes = Math.ceil((hit.until - now) / 60_000)
      const wait = minutes > 1 ? `${minutes} minutes` : 'a minute'
      throw new Refusal(`Too many requests. Try again in ${wait}.`, 429)
    }
  }
  return Object.assign(limit, { size: () => hits.size })
}

/** Builds the API over one store. With `bot`, the pots can live in Telegram chats. */
export function createApi(
  db: Db,
  options: {
    bot?: BotOptions
    /** Sends a prepared request to Tempo. Tests pass one that fails on purpose. */
    submit?: typeof chain.submit
    /** Gives a pot test money. Tests pass one that sends nothing. */
    fund?: typeof chain.fund
    /** The network of a new pot that names none. Default testnet. */
    network?: Network
    /** Whether a network has the accounts that a pot is. Tests pass one that asks no node. */
    live?: typeof chain.live
    /** How long to wait before a submission is tried again. Default 4 seconds. */
    retryMs?: number
    /** The secret that binds the paid demo's challenges. Without it the demo is off. */
    mppSecret?: string
  } = {},
) {
  // Stores made before pots had a colour or a network, or members a token, gain the column
  // here. Every pot of such a store is on testnet, the one network there was. Nothing reads
  // `kind` now, nor the `bounties` and `claims` tables that an old store can hold: pots once
  // had bounties.
  for (const column of [
    "pots ADD COLUMN color TEXT NOT NULL DEFAULT 'cream'",
    "pots ADD COLUMN kind TEXT NOT NULL DEFAULT 'group'",
    "pots ADD COLUMN network TEXT NOT NULL DEFAULT 'testnet'",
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
  async function balancesOf(network: Network, address: Address) {
    const hit = balances.get(address)
    if (hit && Date.now() - hit.at < 2500) return hit.value
    const value = await chain.balances(network, address).catch(() => hit?.value ?? null)
    balances.set(address, { at: Date.now(), value })
    return value
  }

  // What an agent's key can still spend changes only when it pays, so a short cache is enough.
  type Limit = Awaited<ReturnType<typeof chain.remaining>>
  const limits = new Map<string, { at: number; value: Limit | null }>()
  async function limitOf(network: Network, address: Address, key: Address, token: Address) {
    const hit = limits.get(key)
    if (hit && Date.now() - hit.at < 2500) return hit.value
    const value = await chain
      .remaining(network, address, key, token)
      .catch(() => hit?.value ?? null)
    limits.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * Brings the agents of a pot in line with their requests. The requests are the record: an
   * agent is active once its budget lands, refused once its request is cancelled, voided or
   * failed, and revoked once a revoke of its key lands. Every way that a request closes passes
   * here before anyone reads the agents.
   */
  function syncAgents(potId: string) {
    // A pairing link that ran out can no longer be answered, so its row is of no use.
    db.run(
      "DELETE FROM agents WHERE pot_id = ? AND status = 'pairing' AND created_at < ?",
      potId,
      Date.now() - PAIRING_MS,
    )
    db.run(
      `UPDATE agents SET status = 'active' WHERE pot_id = ? AND status = 'asked'
         AND proposal_id IN (SELECT id FROM proposals WHERE status = 'sent')`,
      potId,
    )
    db.run(
      `UPDATE agents SET status = 'refused' WHERE pot_id = ? AND status = 'asked'
         AND proposal_id IN (SELECT id FROM proposals WHERE status IN ('void', 'failed'))`,
      potId,
    )
    db.run(
      `UPDATE agents SET status = 'revoked' WHERE pot_id = ? AND status = 'active'
         AND key IN (SELECT json_extract(detail, '$.key') FROM proposals
                     WHERE pot_id = ? AND kind = 'revoke' AND status = 'sent')`,
      potId,
      potId,
    )
  }

  const seconds = () => Math.floor(Date.now() / 1000)

  /** Whether a key of an agent can sign on Tempo now: active and not past its expiry. */
  const live = (row: AgentRow) => row.status === 'active' && (row.expiry ?? 0) > seconds()

  /** The agents of a pot as a view shows them, with what each key has left on Tempo. */
  async function agentsOf(pot: PotRow, rows: AgentRow[]): Promise<Agent[]> {
    const left = (row: AgentRow) =>
      pot.address && row.key && live(row)
        ? limitOf(pot.network, pot.address, row.key, row.token)
        : Promise.resolve(null)
    return Promise.all(
      rows.map(async (agent) => {
        // A boost shows while the members can still approve it, and while its key can sign.
        const boosts = (
          db.all(
            "SELECT * FROM agents WHERE parent = ? AND kind = 'boost' ORDER BY created_at, rowid",
            agent.id,
          ) as AgentRow[]
        ).filter((b) => b.status === 'asked' || live(b))
        const [limit, ...boostLimits] = await Promise.all([left(agent), ...boosts.map(left)])
        return {
          id: agent.id,
          name: agent.name,
          key: agent.key,
          status: agent.status,
          token: agent.token,
          amount: agent.amount,
          period: agent.period,
          expiry: agent.expiry,
          remaining: limit?.remaining ?? null,
          periodEnd: limit?.periodEnd ?? null,
          proposalId: agent.proposal_id,
          boosts: boosts.map((b, i) => ({
            id: b.id,
            key: b.key!,
            amount: b.amount,
            reason: b.reason ?? '',
            status: b.status as Agent['boosts'][number]['status'],
            remaining: boostLimits[i]?.remaining ?? null,
            expiry: b.expiry!,
            proposalId: b.proposal_id!,
          })),
        }
      }),
    )
  }

  async function view(potId: string): Promise<Pot> {
    const row = potRow(potId)
    syncAgents(potId)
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
    const [held, agents] = await Promise.all([
      row.address ? balancesOf(row.network, row.address) : null,
      // The newest agents, refused ones aside: those never held a key.
      agentsOf(
        row,
        db.all(
          `SELECT * FROM agents WHERE pot_id = ? AND kind = 'budget' AND status != 'refused'
             ORDER BY created_at DESC, rowid DESC LIMIT 12`,
          potId,
        ) as AgentRow[],
      ),
    ])
    const signed = new Map(proposals.map((p) => [p.id, approvalsOf(p.id)]))
    // A proposal that waits on Tempo is tried again as its members look at the pot. The tries
    // are in memory. After a restart there is no record of them, and then a proposal that has
    // the approvals it needs is one that waits: a look at the pot is what sends it.
    for (const p of proposals) {
      if (p.status !== 'open' || sending.has(p.id)) continue
      const tried = tries.get(p.id)
      if (
        tried
          ? Date.now() - tried.at < (options.retryMs ?? 4000)
          : !row.config || !pick(signed.get(p.id)!, ownersOf(row), row.threshold)
      )
        continue
      tries.set(p.id, { count: 0, hashes: [], ...tried, at: Date.now() })
      void settle(p.id)
        .then(() => bot?.show(p.id))
        .catch((error) => console.error(error))
    }
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      demo: row.demo === 1,
      network: row.network,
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
        approvals: signed.get(p.id)!.map((a) => a.address),
        wire: p.status === 'open' ? p.wire : null,
        txHash: p.tx_hash,
        error: p.error,
        createdAt: p.created_at,
      })),
      agents: agents.reverse(),
    }
  }

  /** The approvals of a proposal, oldest first. */
  const approvalsOf = (proposalId: string) =>
    db.all(
      'SELECT address, signature FROM approvals WHERE proposal_id = ? ORDER BY rowid',
      proposalId,
    ) as { address: Address; signature: string }[]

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
    /<!DOCTYPE|<html|HTTP request failed|fetch failed|timed? ?out|\b50\d\b|\b429\b|ECONN|network|Bad Gateway|Service Unavailable|Gateway Time-?out/i.test(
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
    const signatures = pick(approvalsOf(proposalId), ownersOf(row), row.threshold)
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
        row.network,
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
        const records = await Promise.all(
          hashes.map((h) => chain.receipt(row.network, h).catch(() => null)),
        )
        const record = records.find((r) => r !== null)
        if (record) close(record.hash, record.ok)
        else if (count < MAX_TRIES) again()
        // With no record after every try, the likely case stands: it landed and it worked.
        else close(hash ?? null, true)
      } else if (unreachable(message) && count < MAX_TRIES) again()
      else {
        // The log keeps what the node said. The members get a plain sentence: the node's own
        // words can be long, and they are not written for the people in a pot.
        if (!unreachable(message)) console.error(error)
        db.run(
          "UPDATE proposals SET status = 'failed', error = ? WHERE id = ?",
          unreachable(message)
            ? 'Tempo did not answer after several tries.'
            : 'Tempo refused this request. Make it again.',
          proposalId,
        )
      }
    } finally {
      sending.delete(proposalId)
      // A request for an agent's key that landed or failed changes the agent.
      syncAgents(row.id)
    }
  }

  const limit = limiter()

  // The network of a new pot that names none.
  const usual = options.network ?? 'testnet'

  // Tempo turns on the accounts that a pot is with an upgrade, one network at a time. Testnet
  // has them. A network that has them keeps them, so each is asked until it says yes.
  const ready = new Set<Network>(['testnet'])

  /** Refuses a new pot on a network that cannot hold one yet. */
  async function takesPots(network: Network) {
    if (ready.has(network)) return
    const has = await (options.live ?? chain.live)(network).catch(() => null)
    if (has === null) throw new Refusal('Tempo did not answer. Try again.', 409)
    if (!has) throw new Refusal(`Tempo ${network} cannot hold a pot yet.`, 409)
    ready.add(network)
  }

  // A key proves itself by its signature of the sign-in hash of a challenge. A challenge
  // lasts five minutes and is answered once. One that was made for an address is for that
  // key only. One that was made for no address is for the key that answers it: a passkey
  // that signs in on a new device is not known until it has signed.
  const challenges = new Map<string, { address: string | null; at: number }>()

  /** Takes a challenge out of the store, if it can still be answered. Any answer uses it up. */
  function spent(challenge: unknown) {
    const issued = typeof challenge === 'string' ? challenges.get(challenge) : undefined
    if (!issued) return null
    challenges.delete(challenge as string)
    return Date.now() - issued.at < CHALLENGE_MS ? issued : null
  }

  /** Refuses unless `signature` is the answer of the key at `address` to a live challenge. */
  function proven(address: unknown, challenge: unknown, signature: unknown) {
    const issued = spent(challenge)
    if (
      !issued ||
      typeof address !== 'string' ||
      !isAddress(address, { strict: false }) ||
      (issued.address !== null && !same(issued.address, address))
    )
      throw new Refusal('This sign-in ran out. Try again.', 403)
    if (
      typeof signature !== 'string' ||
      !chain.signedBy(signInHash(challenge as string), getAddress(address), signature)
    )
      throw new Refusal('This is not the signature of this key.', 403)
  }

  /**
   * Whether a request to open a pot or to join one proves the key of its member. A request
   * with no proof is as good as before. One with a wrong proof is refused.
   */
  function proof(body: Record<string, any>, address: Address) {
    if (body.challenge === undefined && body.signature === undefined) return false
    proven(address, body.challenge, body.signature)
    return true
  }

  /** A member's token. It is made at the first proof of the member's key. */
  function tokenOf(member: Pick<MemberRow, 'pot_id' | 'address' | 'token'>) {
    if (member.token) return member.token
    const token = id(24)
    db.run(
      'UPDATE members SET token = ? WHERE pot_id = ? AND address = ?',
      token,
      member.pot_id,
      member.address,
    )
    return token
  }

  function newMember(body: Partial<NewMember>): NewMember {
    if (
      typeof body.address !== 'string' ||
      !isAddress(body.address) ||
      isAddressEqual(body.address, zeroAddress)
    )
      throw new Refusal('The key address is not valid.')
    const member: NewMember = {
      name: named(body.name, 24),
      // One form for every stored address, so the same key is always the same row.
      address: getAddress(body.address),
      credentialId: text(body.credentialId, 512),
      publicKey: text(body.publicKey, 512),
      kind: body.kind === 'local' ? 'local' : 'passkey',
    }
    // The address of a key comes from its public key. A row that holds another public key
    // could never be signed in to.
    if (!same(chain.addressOf(member.publicKey), member.address))
      throw new Refusal('The public key is not the key of this address.')
    return member
  }

  // A member has a token from the start only when the request proved the member's key. A
  // request with no proof gets none: anyone can send one under any address.
  function addMember(
    potId: string,
    member: NewMember,
    status: Member['status'],
    token: string | null,
  ) {
    db.run(
      'INSERT INTO members (pot_id, address, name, weight, status, kind, credential_id, public_key, joined_at, token) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)',
      potId,
      member.address,
      member.name,
      status,
      member.kind,
      member.credentialId,
      member.publicKey,
      Date.now(),
      token,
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
  api.use('/signin', readBody)
  api.use('/agents/*', readBody)

  // Opens a lobby. The pot has no address until the lobby closes.
  api.post('/pots', async (c) => {
    limit(`create:${caller(c)}`, 40, 3_600_000)
    const body = c.get('body')
    // Both are checked before anything is stored, so a refused request leaves no pot.
    const name = named(body.name, 32)
    const member = newMember(body.member ?? {})
    // A demo pot takes test money, so it is on testnet whatever a new pot is on.
    const network = body.network ?? (body.demo ? 'testnet' : usual)
    if (!isNetwork(network)) throw new Refusal('The network is testnet or mainnet.')
    if (body.demo && network !== 'testnet') throw new Refusal('A demo pot is on testnet.')
    await takesPots(network)
    // A browser key proves itself in the same request, so its device has the token at once.
    const memberToken = proof(body, member.address) ? id(24) : null
    const potId = id(10)
    const creatorToken = id(24)
    db.run(
      "INSERT INTO pots (id, name, status, demo, creator_token, threshold, created_at, color, network) VALUES (?, ?, 'lobby', ?, ?, 1, ?, ?, ?)",
      potId,
      name,
      body.demo ? 1 : 0,
      creatorToken,
      Date.now(),
      isGlaze(body.color) ? body.color : 'cream',
      network,
    )
    addMember(potId, member, 'active', memberToken)
    // A pot opened from a chat's setup link lives in that chat.
    if (typeof body.chat === 'string') await bot?.connect(body.chat, potId)
    return c.json({ id: potId, creatorToken, ...(memberToken ? { memberToken } : {}) })
  })

  api.get('/pots/:id', async (c) => c.json(await view(c.req.param('id'))))

  // The network of a new pot, so the web app can say which money the pot will hold.
  api.get('/network', (c) => c.json({ network: usual }))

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

  // Joins a lobby, or asks to join a pot that is already open. A request that proves its key
  // also takes back a place that someone else took under the key's address.
  api.post('/pots/:id/members', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    const member = newMember(body)
    const proved = proof(body, member.address)
    const members = memberRows(row.id)
    const before = members.filter((m) => same(m.address, member.address))
    const place = before.find((m) => m.status !== 'removed')
    if (place) {
      if (!proved) throw new Refusal('This key is already in the pot.', 409, 'taken')
      // Anyone with the link could have made this row, under a name of their choice. The
      // holder of the key says who the member is. The status and the weight stay: the
      // members or the lobby gave those to the address.
      db.run(
        'UPDATE members SET name = ?, credential_id = ?, public_key = ?, kind = ? WHERE pot_id = ? AND address = ?',
        member.name,
        member.credentialId,
        member.publicKey,
        member.kind,
        row.id,
        place.address,
      )
      return c.json({ ...(await view(row.id)), memberToken: tokenOf(place) })
    }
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
    const memberToken = proved ? id(24) : null
    addMember(row.id, member, row.status === 'lobby' ? 'active' : 'pending', memberToken)
    await bot?.say(
      row.id,
      `${escape(member.name)} ${row.status === 'lobby' ? 'joined the pot.' : 'asked to join the pot.'}`,
    )
    return c.json({ ...(await view(row.id)), ...(memberToken ? { memberToken } : {}) })
  })

  // Takes someone out of a lobby. Only the creator can: a lobby has no rule yet, and its
  // creator is the one who starts the pot with the people in it.
  api.post('/pots/:id/members/remove', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    if (body.creatorToken !== row.creator_token)
      throw new Refusal('Only the person who opened the lobby can take someone out.', 403)
    if (row.status !== 'lobby')
      throw new Refusal('The pot has started. Its members now approve who leaves.', 409)
    const members = memberRows(row.id)
    const member = members.find((m) => same(m.address, body.member))
    if (!member) throw new Refusal('This key is not a member.', 404)
    if (members.length < 2)
      throw new Refusal('A pot needs one member. Delete the pot instead.', 409)
    db.run('DELETE FROM members WHERE pot_id = ? AND address = ?', row.id, member.address)
    await bot?.say(row.id, `${escape(member.name)} was taken out of the pot.`)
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
    // A key that the members gave an agent keeps working on Tempo after the pot is gone from
    // here, and money that reaches the address later would be the agent's alone to spend.
    // A demo pot holds test money, so it can go with its agents.
    syncAgents(row.id)
    const keys = db.all('SELECT * FROM agents WHERE pot_id = ?', row.id) as AgentRow[]
    if (!row.demo && keys.some(live))
      throw new Refusal('An agent of this pot still holds a key. Revoke it first.', 409)
    if (row.address && !row.demo) {
      // Read the balance again, not from the short cache.
      balances.delete(row.address)
      const held = await balancesOf(row.network, row.address)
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
    // What the chat said to the bot was about this pot. It goes with the pot, so a pot that
    // the chat sets up later starts with no memory of this one.
    db.run(
      'DELETE FROM chat_log WHERE chat_id IN (SELECT chat_id FROM chats WHERE pot_id = ?)',
      row.id,
    )
    const mine = '(SELECT id FROM proposals WHERE pot_id = ?)'
    db.run(`DELETE FROM approvals WHERE proposal_id IN ${mine}`, row.id)
    db.run(`DELETE FROM chat_posts WHERE proposal_id IN ${mine}`, row.id)
    for (const table of ['proposals', 'members', 'chats', 'agents'])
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
    const members = active(row.id)
    // A weight for a key that is not in the lobby would be dropped in silence, and the pot
    // would start with a rule that its creator did not pick.
    const stray = weights.find(([address]) => !members.some((m) => same(address, m.address)))
    if (stray) throw new Refusal(`No member has the key ${stray[0].slice(0, 48)}.`)
    const owners = members.map((m) => ({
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
    // A demo pot is free to make, so the limit of one pot does not hold back one caller. The
    // faucet behind the tap serves everyone.
    limit(`fund:${caller(c)}`, 12, 3_600_000)
    if (!(await (options.fund ?? chain.fund)(row.address, tap())))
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
    const open = db.all(
      "SELECT kind, detail FROM proposals WHERE pot_id = ? AND status = 'open'",
      row.id,
    ) as Pick<ProposalRow, 'kind' | 'detail'>[]

    // Each field is checked here, before Tempo is asked, so a wrong request gets an answer
    // that names the field and not the one about the fee.
    let kind: Proposal['kind'] = 'config'
    let detail: PayDetail | ConfigDetail
    let prepare: () => Promise<string>
    if (body.kind === 'pay') {
      const { to } = body
      if (typeof to !== 'string' || !isAddress(to))
        throw new Refusal('The recipient address is not valid.')
      const amount = amountOf(body.amount)
      const held = currenciesOn(row.network)
      const token = body.token ?? held[0]!.token
      if (typeof token !== 'string') throw new Refusal('The currency address is not valid.')
      const currency = held.find((c) => same(c.token, token))
      if (!currency) throw new Refusal('The pot does not hold that currency.')
      const memo = body.memo ?? ''
      if (typeof memo !== 'string') throw new Refusal('Send the memo as text.')
      kind = 'pay'
      detail = {
        to,
        amount,
        memo: memo.slice(0, 60),
        token: currency.token,
        ...(asker ? { asker } : {}),
      }
      prepare = () => chain.preparePayment(row.network, address, saved, to, amount, currency.token)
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
      // Two open requests for the same change would both collect approvals, and the one
      // that lands second fails. The same kind, member and threshold give the same owners
      // and threshold.
      const twin = open.some((p) => {
        if (p.kind !== 'config') return false
        const other = JSON.parse(p.detail) as ConfigDetail
        return (
          other.threshold === threshold &&
          other.owners.length === next.length &&
          next.every((o) =>
            other.owners.some((x) => same(x.owner, o.owner) && x.weight === o.weight),
          )
        )
      })
      if (twin) throw new Refusal('The same request is already open.', 409)
      detail = { owners: next, threshold, summary }
      prepare = () => chain.prepareUpdate(row.network, address, saved, { owners: next, threshold })
    }
    return lodge(row, by, kind, detail, prepare)
  }

  /**
   * Stores one request that passed every check, with the transaction that `prepare` makes.
   * Members, the bot and agents all ask through here.
   */
  async function lodge(
    row: PotRow,
    by: Address,
    kind: Proposal['kind'],
    detail: Proposal['detail'],
    prepare: () => Promise<string>,
  ) {
    const open = db.get<{ n: number }>(
      "SELECT count(*) AS n FROM proposals WHERE pot_id = ? AND status = 'open'",
      row.id,
    )!
    // The view carries every open request, so a pot holds only so many of them.
    if (open.n >= MAX_OPEN)
      throw new Refusal(
        `This pot has ${MAX_OPEN} open requests. Approve or cancel some of them first.`,
        409,
      )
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

  /** A budget row of the pot: the agent itself, not one of its boosts. */
  function agentRow(potId: string, agentId: unknown) {
    const agent = db.get(
      "SELECT * FROM agents WHERE pot_id = ? AND id = ? AND kind = 'budget'",
      potId,
      String(agentId),
    ) as AgentRow | null
    if (!agent) throw new Refusal('No such agent.', 404)
    return agent
  }

  /** The open requests to revoke a key, by the key. */
  const revoking = (potId: string) =>
    new Set(
      (
        db.all(
          "SELECT detail FROM proposals WHERE pot_id = ? AND kind = 'revoke' AND status = 'open'",
          potId,
        ) as Pick<ProposalRow, 'detail'>[]
      ).map((p) => (JSON.parse(p.detail) as RevokeDetail).key),
    )

  /**
   * Ends an agent: each key of it that can still sign gets a request to revoke it, one key to a
   * request, as each request makes one call. Its requests for a key that the members have not
   * approved are voided at once, so none of them can land after the revoke. An agent that holds
   * no live key is revoked at once: nothing on Tempo needs to change.
   */
  async function revoke(row: PotRow, agentId: unknown, by: Address) {
    if (row.status !== 'open' || !row.address || !row.config)
      throw new Refusal('Close the lobby first.', 409)
    syncAgents(row.id)
    const agent = agentRow(row.id, agentId)
    if (agent.status === 'revoked' || agent.status === 'refused')
      throw new Refusal('This agent is already revoked.', 409)
    const boosts = db.all(
      "SELECT * FROM agents WHERE parent = ? AND kind = 'boost'",
      agent.id,
    ) as AgentRow[]
    const asked = [agent, ...boosts].filter((a) => a.status === 'asked' && a.proposal_id)
    for (const a of asked)
      db.run(
        "UPDATE proposals SET status = 'void', error = 'The agent was revoked.' WHERE id = ? AND status = 'open'",
        a.proposal_id,
      )
    if (agent.status === 'pairing') db.run('UPDATE agents SET code = NULL WHERE id = ?', agent.id)
    syncAgents(row.id)
    const pending = revoking(row.id)
    const keys = [agent, ...boosts].filter((a) => live(a) && !pending.has(a.key!))
    const saved = JSON.parse(row.config) as chain.SavedConfig
    const made: string[] = []
    for (const a of keys) {
      const detail: RevokeDetail = { agent: agent.name, key: a.key! }
      made.push(
        await lodge(row, by, 'revoke', detail, () =>
          chain.prepareKeychain(row.network, row.address!, saved, 'revoke', detail, agent.token),
        ),
      )
    }
    if (!keys.length) {
      const underWay = [agent, ...boosts].some((a) => a.key && pending.has(a.key))
      if (underWay && !asked.length)
        throw new Refusal('The request to revoke this agent is already open.', 409)
      // With no key on Tempo and no revoke under way, the agent ends here.
      if (!underWay)
        db.run(
          "UPDATE agents SET status = 'revoked' WHERE id = ? OR (parent = ? AND status != 'refused')",
          agent.id,
          agent.id,
        )
    }
    return [...asked.map((a) => a.proposal_id!), ...made]
  }

  // A member asks the group for a payment or a change. It shows in the pot's chat too.
  api.post('/pots/:id/proposals', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    const by = actor(row.id, body, 'Only members can propose.')
    // The request is made first: with no bot, `bot?.show(...)` would not run its argument.
    const shown =
      body.kind === 'revoke'
        ? await revoke(row, body.agent, by.address)
        : [await propose(row, body, by.address)]
    for (const proposalId of shown) await bot?.show(proposalId)
    return c.json(await view(row.id))
  })

  // A member gives an agent a budget. The server keeps the member's numbers and makes a
  // pairing link: the agent answers it with its key, and the budget becomes a request then.
  api.post('/pots/:id/agents', async (c) => {
    const row = potRow(c.req.param('id'))
    const body = c.get('body')
    const by = actor(row.id, body, 'Only members can give an agent a budget.')
    if (row.status !== 'open' || !row.address) throw new Refusal('Close the lobby first.', 409)
    // With no name, the agent names itself when it pairs.
    const name = body.name === undefined || body.name === '' ? '' : named(body.name, 24)
    const amount = amountOf(body.amount)
    // A budget is in a currency of the pot's network: a key's limit in a token that the pot
    // cannot hold would spend nothing.
    const held = currenciesOn(row.network)
    const token = body.token ?? held[0]!.token
    if (typeof token !== 'string') throw new Refusal('The currency address is not valid.')
    const currency = held.find((c) => same(c.token, token))
    if (!currency) throw new Refusal('The pot does not hold that currency.')
    const period = Number(body.period)
    if (!periods.includes(period)) throw new Refusal('Pick a day or a week.')
    const days = Number(body.days)
    if (!durations.includes(days)) throw new Refusal(`Pick ${durations.join(', ')} days.`)
    syncAgents(row.id)
    const { n } = db.get<{ n: number }>(
      "SELECT count(*) AS n FROM agents WHERE pot_id = ? AND kind = 'budget' AND status IN ('pairing', 'asked', 'active')",
      row.id,
    )!
    if (n >= MAX_AGENTS)
      throw new Refusal(`This pot has ${MAX_AGENTS} agents. Revoke one first.`, 409)
    limit(`pairing:${row.id}:${by.address.toLowerCase()}`, 20, 3_600_000)
    const agentId = id(10)
    const code = id(20)
    db.run(
      "INSERT INTO agents (id, pot_id, kind, name, status, token, amount, period, days, code, by, created_at) VALUES (?, ?, 'budget', ?, 'pairing', ?, ?, ?, ?, ?, ?, ?)",
      agentId,
      row.id,
      name,
      currency.token,
      amount,
      period,
      days,
      code,
      by.address,
      Date.now(),
    )
    // The code goes to this member only. A view of the pot never carries it: anyone with the
    // pot's link could pair their own key with it.
    return c.json({ ...(await view(row.id)), pairing: { id: agentId, code } })
  })

  /**
   * The key that an agent's request proves. An agent signs the sign-in hash of a challenge with
   * its secp256k1 key, as a member's key signs in. A member's token proves nothing here.
   */
  function agentKey(body: Record<string, any>) {
    if (body.challenge === undefined || body.signature === undefined)
      throw new Refusal('Sign this request with the agent key.', 403)
    if (typeof body.key !== 'string' || !isAddress(body.key, { strict: false }))
      throw new Refusal('The agent key is not valid.')
    if (typeof body.signature !== 'string' || !SECP256K1_SIGNATURE.test(body.signature))
      throw new Refusal('Sign with a secp256k1 key.', 403)
    proven(body.key, body.challenge, body.signature)
    return getAddress(body.key)
  }

  /** The agent that an agent's request comes from, as its requests left it. */
  function agentOf(body: Record<string, any>) {
    const key = agentKey(body)
    const found = db.get("SELECT pot_id FROM agents WHERE kind = 'budget' AND key = ?", key) as {
      pot_id: string
    } | null
    if (!found) throw new Refusal('This key is not the key of an agent.', 404)
    syncAgents(found.pot_id)
    return db.get("SELECT * FROM agents WHERE kind = 'budget' AND key = ?", key) as AgentRow
  }

  /** Whether a key was ever given to an agent. Tempo never lets a revoked key back in. */
  const used = (key: Address) => db.get('SELECT id FROM agents WHERE key = ?', key) !== null

  // An agent answers a pairing link with its key. The budget becomes a request with the
  // numbers that the member set: the agent picks only the key.
  api.post('/agents/pair', async (c) => {
    limit(`pair:${caller(c)}`, 20, 600_000)
    const body = c.get('body')
    const key = agentKey(body)
    const agent = (
      typeof body.code === 'string'
        ? db.get("SELECT * FROM agents WHERE code = ? AND status = 'pairing'", body.code)
        : null
    ) as AgentRow | null
    if (!agent || Date.now() - agent.created_at > PAIRING_MS)
      throw new Refusal('This pairing link is old or was used. Ask the members for a new one.', 404)
    if (used(key)) throw new Refusal('This key already has a budget. Make a new key.', 409)
    const row = potRow(agent.pot_id)
    const name = agent.name || (body.name === undefined ? 'Agent' : named(body.name, 24))
    const detail: BudgetDetail = {
      agent: name,
      key,
      token: agent.token,
      amount: agent.amount,
      period: agent.period,
      expiry: seconds() + agent.days * DAY,
    }
    // The code is spent and the key taken before Tempo is asked, so a second agent cannot
    // answer the code meanwhile, nor the same key pair twice. If Tempo does not prepare the
    // request, the code can be answered again.
    db.run('UPDATE agents SET code = NULL, key = ? WHERE id = ?', key, agent.id)
    let proposalId: string
    try {
      proposalId = await lodge(row, agent.by, 'budget', detail, () =>
        chain.prepareKeychain(
          row.network,
          row.address!,
          JSON.parse(row.config!),
          'budget',
          detail,
          agent.token,
        ),
      )
    } catch (error) {
      db.run('UPDATE agents SET code = ?, key = NULL WHERE id = ?', body.code, agent.id)
      throw error
    }
    db.run(
      "UPDATE agents SET status = 'asked', name = ?, key = ?, expiry = ?, proposal_id = ? WHERE id = ?",
      name,
      key,
      detail.expiry,
      proposalId,
      agent.id,
    )
    await bot?.show(proposalId)
    return c.json({
      pot: { id: row.id, name: row.name, address: row.address, network: row.network },
      agent: { id: agent.id, status: 'asked' },
      proposal: { id: proposalId, kind: 'budget', detail },
    })
  })

  // What an agent can still spend, its live boosts and its asks.
  api.post('/agents/status', async (c) => {
    limit(`agent:${caller(c)}`, 60, 600_000)
    const agent = agentOf(c.get('body'))
    const row = potRow(agent.pot_id)
    const [shown] = await agentsOf(row, [agent])
    const asks = db.all(
      "SELECT * FROM agents WHERE parent = ? AND kind = 'boost' AND status IN ('asked', 'refused') ORDER BY created_at DESC, rowid DESC LIMIT 5",
      agent.id,
    ) as AgentRow[]
    return c.json({
      status: agent.status,
      pot: { id: row.id, name: row.name, address: row.address, network: row.network },
      name: agent.name,
      token: agent.token,
      amount: agent.amount,
      period: agent.period,
      expiry: agent.expiry,
      remaining: shown!.remaining,
      periodEnd: shown!.periodEnd,
      boosts: shown!.boosts
        .filter((b) => b.status === 'active')
        .map(({ key, amount, status, remaining, expiry }) => ({
          key,
          amount,
          status,
          remaining,
          expiry,
        })),
      asks: asks.map((a) => ({
        id: a.proposal_id,
        key: a.key,
        amount: a.amount,
        reason: a.reason,
        status: a.status,
      })),
    })
  })

  // An agent asks the pot for more, once, with a fresh key. The ask is an ordinary request:
  // the members see it on the pot's page and in its chat, and approve it or turn it down.
  api.post('/agents/ask', async (c) => {
    limit(`agent:${caller(c)}`, 60, 600_000)
    const body = c.get('body')
    const agent = agentOf(body)
    if (!live(agent))
      throw new Refusal('This agent has no budget now. The members must approve one first.', 409)
    const row = potRow(agent.pot_id)
    const amount = amountOf(body.amount)
    const most = parseUnits(agent.amount, decimals) * ASK_FACTOR
    if (parseUnits(amount, decimals) > most)
      throw new Refusal(
        `Ask for at most ${cash(formatUnits(most, decimals))}, ten times the budget.`,
      )
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (!reason || reason.length > 120 || !reason.replace(UNSEEN, ''))
      throw new Refusal('Give a reason of 1 to 120 characters.')
    const boostKey = body.boostKey
    if (
      typeof boostKey !== 'string' ||
      !isAddress(boostKey, { strict: false }) ||
      isAddressEqual(boostKey, zeroAddress)
    )
      throw new Refusal('The boost key is not valid.')
    const fresh = getAddress(boostKey)
    if (used(fresh)) throw new Refusal('This key was used before. Make a new key.', 409)
    if (revoking(row.id).has(agent.key!))
      throw new Refusal('The members are revoking this agent.', 409)
    const { n } = db.get<{ n: number }>(
      "SELECT count(*) AS n FROM agents WHERE parent = ? AND kind = 'boost' AND status = 'asked'",
      agent.id,
    )!
    if (n >= MAX_ASKS)
      throw new Refusal(`${MAX_ASKS} asks wait for the members. Wait for an answer first.`, 409)
    limit(`ask:${agent.id}`, 6, 3_600_000)
    const detail: BoostDetail = {
      agent: agent.name,
      key: fresh,
      token: agent.token,
      amount,
      reason,
      expiry: seconds() + BOOST_SECONDS,
    }
    // The row is stored first, so a second ask with the same key finds it used.
    const boostId = id(10)
    db.run(
      "INSERT INTO agents (id, pot_id, kind, parent, name, key, status, token, amount, period, days, expiry, reason, by, created_at) VALUES (?, ?, 'boost', ?, ?, ?, 'asked', ?, ?, 0, 0, ?, ?, ?, ?)",
      boostId,
      row.id,
      agent.id,
      agent.name,
      fresh,
      agent.token,
      amount,
      detail.expiry,
      reason,
      agent.key,
      Date.now(),
    )
    let proposalId: string
    try {
      proposalId = await lodge(row, agent.key!, 'boost', detail, () =>
        chain.prepareKeychain(
          row.network,
          row.address!,
          JSON.parse(row.config!),
          'boost',
          detail,
          agent.token,
        ),
      )
    } catch (error) {
      db.run('DELETE FROM agents WHERE id = ?', boostId)
      throw error
    }
    db.run('UPDATE agents SET proposal_id = ? WHERE id = ?', proposalId, boostId)
    await bot?.show(proposalId)
    return c.json({
      id: proposalId,
      boost: { id: boostId, key: fresh, amount, expiry: detail.expiry },
    })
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
      digest = await chain.approvalDigest(row.network, proposal.wire).catch((error) => {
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
      const { network } = potRow(proposal.pot_id)
      receipt = (await chain.receipt(network, proposal.tx_hash)) ?? undefined
      if (!receipt) throw new Refusal('Tempo does not have this transaction yet.', 404)
      receipts.set(proposal.tx_hash, receipt)
    }
    return c.json(receipt)
  })

  // A proposer can withdraw an open proposal. An agent's request for a key has no member who
  // made it, so any member can turn it down: one no is enough, as for a request to join.
  api.post('/proposals/:id/cancel', async (c) => {
    const body = c.get('body')
    const proposal = db.get(
      'SELECT * FROM proposals WHERE id = ?',
      c.req.param('id'),
    ) as ProposalRow | null
    if (!proposal) throw new Refusal('No such proposal.', 404)
    const asked = proposal.kind === 'budget' || proposal.kind === 'boost'
    if (!asked && !same(proposal.by, body.by))
      throw new Refusal('Only the proposer can cancel.', 403)
    const member = actor(
      proposal.pot_id,
      body,
      asked ? 'Only members can turn down a request.' : 'Only the proposer can cancel.',
    )
    db.run(
      "UPDATE proposals SET status = 'void', error = ? WHERE id = ? AND status = 'open'",
      asked && !same(proposal.by, member.address) ? 'Turned down.' : 'Cancelled.',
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

  // A paid demo for agents: a fortune for ten cents of OUSD, paid over the Machine Payments
  // Protocol to the tap's address, so the test money goes back where it came from.
  let teller: ReturnType<typeof fortuneTeller> | null = null
  api.get('/demo/fortune', async (c) => {
    if (!options.mppSecret)
      throw new Refusal('The paid demo is off: this server has no MPP_SECRET_KEY.', 503)
    teller ??= fortuneTeller(db, options.mppSecret, privateKeyToAddress(tap()))
    return teller(c.req.raw)
  })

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

  api.post('/challenge', (c) => {
    limit(`challenge:${caller(c)}`, 30, 600_000)
    const { address } = c.get('body')
    if (
      address !== undefined &&
      (typeof address !== 'string' || !isAddress(address, { strict: false }))
    )
      throw new Refusal('The key address is not valid.')
    // The oldest challenges are first, so the ones that ran out leave from the front.
    for (const [challenge, issued] of challenges) {
      if (Date.now() - issued.at < CHALLENGE_MS) break
      challenges.delete(challenge)
    }
    const challenge = toHex(crypto.getRandomValues(new Uint8Array(32)))
    challenges.set(challenge, { address: address ?? null, at: Date.now() })
    return c.json({ challenge })
  })

  // Gives a key the tokens of its pots, for its signature of the sign-in hash of a challenge.
  // A member's device gets its tokens here, or with a proof in its request to open a pot or
  // to join one, or at `/signin`, and nowhere else.
  api.post('/tokens', (c) => {
    limit(`tokens:${caller(c)}`, 30, 600_000)
    const { address, challenge, signature } = c.get('body')
    proven(address, challenge, signature)
    const rows = db.all(
      "SELECT pot_id, address, token FROM members WHERE lower(address) = ? AND status != 'removed'",
      address.toLowerCase(),
    ) as Pick<MemberRow, 'pot_id' | 'address' | 'token'>[]
    return c.json({ tokens: Object.fromEntries(rows.map((row) => [row.pot_id, tokenOf(row)])) })
  })

  // Signs in a passkey that the device has not seen, such as one synced from a phone. The
  // device knows only the credential id that the passkey's answer carries. The server finds
  // the key by it, checks the answer against the public key it stored, and only then says
  // which pots the key is in. Nothing lists the pots of a key without this proof.
  api.post('/signin', (c) => {
    limit(`tokens:${caller(c)}`, 30, 600_000)
    const { credentialId, challenge, signature } = c.get('body')
    const issued = spent(challenge)
    if (!issued) throw new Refusal('This sign-in ran out. Try again.', 403)
    const rows = (
      typeof credentialId === 'string'
        ? db.all(
            "SELECT m.pot_id, m.address, m.public_key, m.name, m.token, p.name AS pot FROM members m JOIN pots p ON p.id = m.pot_id WHERE m.credential_id = ? AND m.status != 'removed' ORDER BY m.joined_at, m.rowid",
            credentialId,
          )
        : []
    ) as (Pick<MemberRow, 'pot_id' | 'address' | 'public_key' | 'name' | 'token'> & {
      pot: string
    })[]
    if (!rows.length)
      throw new Refusal('This passkey is in no pot yet. Open one, or ask a friend for a link.', 404)
    // A row is made by a request to join, which can name any credential id. So the rows
    // count only for the address whose stored public key made this signature.
    const hash = signInHash(challenge)
    const keys = rows
      .filter((row, i) => rows.findIndex((r) => same(r.address, row.address)) === i)
      .slice(0, MAX_SIGN_IN_KEYS)
    const key = keys.find((k) => {
      if (issued.address !== null && !same(issued.address, k.address)) return false
      const envelope = chain.passkeySignature(k.public_key, signature)
      return envelope !== null && chain.signedBy(hash, k.address, envelope)
    })
    if (!key) throw new Refusal('This is not the signature of this key.', 403)
    const mine = rows.filter((row) => same(row.address, key.address))
    return c.json({
      address: key.address,
      publicKey: key.public_key,
      name: key.name,
      pots: mine.map((row) => ({ id: row.pot_id, name: row.pot, token: tokenOf(row) })),
    })
  })

  // An address that is no route gets an answer in JSON, as every route gives. Without this
  // the host that also serves the web client would answer with its page.
  api.all('*', () => {
    throw new Refusal('No such route.', 404)
  })

  return api
}
