// Drives an agent's budget through its whole life on Tempo testnet: a pairing
// link, the members' approval, payments within the limit, a refusal past it,
// a paid fortune, an ask for more, and a revoke. The members are headless
// passkey-type keys, and the agent runs the code of the pot-agent tool.
//
// It needs the network and the testnet faucet: `bun test`.

import { Database } from 'bun:sqlite'
import { expect, setSystemTime, test } from 'bun:test'
import { Hono } from 'hono'
import { parseUnits, zeroAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Account, Actions, createClient, P256 } from 'viem/tempo'
import * as agentTool from '../agent/lib'
import { createApi, type Db, schema } from '../server/app'
import { cardOf } from '../server/card'
import * as chain from '../server/chain'
import { cash, left } from '../shared/agents'
import { currenciesOn } from '../shared/money'
import { keychainCall, matches } from '../shared/rebuild'
import { signInHash } from '../shared/signin'
import type { BoostDetail, BudgetDetail, Pot, Proposal, RevokeDetail } from '../shared/types'
import { decode } from '../shared/wire'

const ousd = '0x20c0000000000000000000006a37DA5C996874BE'
const alpha = '0x20c0000000000000000000000000000000000001'
const client = createClient({ feeToken: ousd, testnet: true })

const sqlite = new Database(':memory:')
sqlite.exec(schema)
const bind = (params: unknown[]) => params as never[]
const db: Db = {
  all: (sql, ...params) => sqlite.query(sql).all(...bind(params)) as never,
  get: (sql, ...params) => sqlite.query(sql).get(...bind(params)) as never,
  run: (sql, ...params) => void sqlite.query(sql).run(...bind(params)),
}
const app = new Hono().route(
  '/api',
  createApi(db, { mppSecret: 'a-test-secret-of-at-least-thirty-two-bytes', retryMs: 200 }),
)
// Set POT_URL to drive a running server, such as `wrangler dev`, in place of the one in this
// process. The tests that reach into the store run only in this process.
const remote = process.env.POT_URL
const send = ((input: RequestInfo | URL, init?: RequestInit) =>
  remote ? fetch(input, init) : app.fetch(new Request(input, init))) as typeof fetch
const origin = remote ?? 'http://pot.test'
// The agent's tool reaches the server in this process.
const server: agentTool.Server = { url: origin, fetch: send }

async function call<T = Pot>(path: string, body?: unknown): Promise<T> {
  const response = await send(`${origin}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = (await response.json()) as { error?: string; code?: string }
  if (!response.ok)
    throw Object.assign(new Error(json.error), { status: response.status, code: json.code })
  return json as T
}

const site = { origin: 'http://pot.test', rpId: 'pot.test' }

function person(name: string) {
  const key = Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), site)
  const member = {
    name,
    address: key.address,
    credentialId: name,
    publicKey: key.publicKey,
    kind: 'local',
  }
  return { key, member, address: key.address, tokens: {} as Record<string, string> }
}

type Person = ReturnType<typeof person>

const as = (who: Person, id: string) => ({ by: who.address, memberToken: who.tokens[id] })

async function prove(who: Person) {
  const { challenge } = await call<{ challenge: `0x${string}` }>('/challenge', {
    address: who.address,
  })
  const { tokens } = await call<{ tokens: Record<string, string> }>('/tokens', {
    address: who.address,
    challenge,
    signature: await who.key.sign({ hash: signInHash(challenge) }),
  })
  Object.assign(who.tokens, tokens)
}

/** A 2-of-2 pot of two people who have their tokens. A demo pot can take test money. */
async function pot2(demo: boolean) {
  const [ana, bea] = ['Ana', 'Bea'].map(person) as [Person, Person]
  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    member: ana.member,
    name: 'Agents',
    demo,
  })
  await call(`/pots/${id}/members`, bea.member)
  for (const who of [ana, bea]) await prove(who)
  await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  return { ana, bea, id, creatorToken }
}

/** One member's approval of one request, as the member's device signs it. */
async function approve(pot: Pot, who: Person, proposalId: string) {
  const proposal = pot.proposals.find((p) => p.id === proposalId)!
  // The device signs only what it can rebuild from what the screen shows.
  expect(matches(pot, proposal, decode(proposal.wire!))).toBe(true)
  const next = await call(`/proposals/${proposalId}/approvals`, {
    address: who.address,
    signature: await client.signTransaction({ ...decode(proposal.wire!), account: who.key }),
  })
  const after = next.proposals.find((p) => p.id === proposalId)
  if (after?.status === 'failed') throw new Error(`Tempo refused the request: ${after.error}`)
  return next
}

/** Both members approve, and the request lands. */
async function approveBoth(pot: Pot, ana: Person, bea: Person, proposalId: string) {
  await approve(pot, ana, proposalId)
  const next = await approve(pot, bea, proposalId)
  expect(next.proposals.find((p) => p.id === proposalId)!.status).toBe('sent')
  return next
}

/** A proof of a key, as an agent's request carries it. */
async function proofBy(privateKey: `0x${string}`, key = privateKeyToAccount(privateKey).address) {
  const { challenge } = await call<{ challenge: string }>('/challenge', {})
  const signature = await privateKeyToAccount(privateKey).sign({ hash: signInHash(challenge) })
  return { key, challenge, signature }
}

const balanceOf = async (address: `0x${string}`) =>
  (await client.token.getBalance({ account: address, token: ousd })).amount

const stale = 'This pairing link is old or was used. Ask the members for a new one.'

test('an agent spends within its budget, asks for more, and stops when revoked', async () => {
  const { ana, bea, id } = await pot2(true)
  let pot = await call(`/pots/${id}/fund`, {})
  expect(BigInt(pot.balance!)).toBeGreaterThan(0n)

  // A member gives an agent $5 a day for 30 days. The code goes to that member alone.
  const made = await call<Pot & { pairing: { id: string; code: string } }>(`/pots/${id}/agents`, {
    ...as(ana, id),
    name: 'Claude',
    amount: '5',
    period: 86_400,
    token: ousd,
    days: 30,
  })
  const { code } = made.pairing
  expect(made.agents).toEqual([
    expect.objectContaining({ id: made.pairing.id, name: 'Claude', status: 'pairing', key: null }),
  ])
  expect(JSON.stringify(await call(`/pots/${id}`))).not.toContain(code)

  // The agent pairs with its key and nothing else: the numbers are the member's.
  const agentKey = generatePrivateKey()
  const agent = privateKeyToAccount(agentKey).address
  const paired = await agentTool.pair(server, code, agentKey, 'Mallory')
  expect(paired.pot).toEqual({ id, name: 'Agents', address: pot.address!, network: 'testnet' })
  expect(paired.proposal.detail).toMatchObject({
    agent: 'Claude',
    key: agent,
    token: ousd,
    amount: '5',
    period: 86_400,
  })
  const expiry = paired.proposal.detail.expiry
  expect(Math.abs(expiry - (Math.floor(Date.now() / 1000) + 30 * 86_400))).toBeLessThan(60)
  // A code is answered once.
  await expect(agentTool.pair(server, code, generatePrivateKey())).rejects.toMatchObject({
    message: stale,
  })

  pot = await call(`/pots/${id}`)
  const budgetId = paired.proposal.id
  expect(pot.proposals.find((p) => p.id === budgetId)).toMatchObject({
    kind: 'budget',
    status: 'open',
    by: ana.address,
  })
  expect(pot.agents[0]).toMatchObject({ status: 'asked', key: agent, expiry })

  // The agent cannot act as a member: it cannot ask, cancel, repaint or make a pairing link.
  const shop = privateKeyToAccount(generatePrivateKey()).address
  const notMember = { status: 403 }
  await expect(
    call(`/pots/${id}/proposals`, { kind: 'pay', by: agent, to: shop, amount: '1' }),
  ).rejects.toMatchObject(notMember)
  await expect(call(`/proposals/${budgetId}/cancel`, { by: agent })).rejects.toMatchObject(
    notMember,
  )
  await expect(call(`/pots/${id}/color`, { by: agent, color: 'rose' })).rejects.toMatchObject(
    notMember,
  )
  await expect(
    call(`/pots/${id}/agents`, { by: agent, amount: '500', period: 86_400, days: 90 }),
  ).rejects.toMatchObject(notMember)
  // Nor can it ask for more before the members approve its budget.
  await expect(
    agentTool.ask(
      server,
      agentKey,
      '1',
      'early',
      privateKeyToAccount(generatePrivateKey()).address,
    ),
  ).rejects.toMatchObject({ detail: { status: 409 } })

  pot = await approveBoth(pot, ana, bea, budgetId)
  expect(pot.agents[0]).toMatchObject({ status: 'active', remaining: '5000000' })
  expect(pot.agents[0]!.periodEnd).toBeGreaterThan(Date.now() / 1000)
  const authorized = await Actions.accessKey.getMetadata(client, {
    account: pot.address!,
    accessKey: agent,
  })
  expect(authorized).toMatchObject({ isRevoked: false, spendPolicy: 'limited' })
  expect(Number(authorized.expiry)).toBe(expiry)

  // The agent pays by itself, with no member's approval.
  const wallet: agentTool.Wallet = {
    server: origin,
    pot: paired.pot,
    agentId: paired.agent.id,
    token: ousd,
    key: agentKey,
    boosts: [],
  }
  const first = await agentTool.pay(wallet, shop, '1')
  expect(first).toMatchObject({ key: agent, boost: false })
  expect(await balanceOf(shop)).toBe(1_000_000n)

  // Past the limit, Tempo refuses the key itself. The tool says so before it tries.
  const access = Account.fromSecp256k1(agentKey, { access: pot.address! })
  await expect(
    client.sendTransactionSync({
      account: access,
      calls: [Actions.token.transfer.call({ token: ousd, to: shop, amount: parseUnits('4.5', 6) })],
    } as never),
  ).rejects.toThrow(/spending limit|SpendingLimitExceeded/)
  await expect(agentTool.pay(wallet, shop, '4.5')).rejects.toMatchObject({ code: 'limit' })
  expect(await balanceOf(shop)).toBe(1_000_000n)

  // The paid demo answers 402 with no payment. The agent pays it from the pot.
  const unpaid = await send(`${origin}/api/demo/fortune`)
  expect(unpaid.status).toBe(402)
  const before = BigInt((await agentTool.status(server, agentKey)).remaining!)
  // The requests the tool sends are kept, so the payment can be sent once more below.
  const sent: { headers: Headers }[] = []
  const recording = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    sent.push(request.clone())
    return send(request)
  }) as typeof fetch
  const fortune = await agentTool.fetchPaid(wallet, `${origin}/api/demo/fortune`, {}, recording)
  expect(fortune.response.status).toBe(200)
  expect((await fortune.response.json()) as object).toEqual({ fortune: expect.any(String) })
  expect(fortune.paid).toMatchObject({ amount: '100000', key: agent })
  // Ten cents, and a fee of less than one cent.
  await Bun.sleep(2600)
  const spent = before - BigInt((await agentTool.status(server, agentKey)).remaining!)
  expect(spent).toBeGreaterThanOrEqual(100_000n)
  expect(spent).toBeLessThan(110_000n)
  // One payment buys one fortune. mppx lets a client that lost the answer send the same
  // payment once more and get its receipt again, and after that the payment buys nothing.
  const credential = sent.at(-1)!.headers.get('authorization')
  expect(credential).toStartWith('Payment ')
  const replay = () =>
    send(`${origin}/api/demo/fortune`, { headers: { authorization: credential! } })
  expect((await replay()).status).toBe(200)
  expect((await replay()).status).toBe(402)

  // The agent asks for more: at most ten times its budget, with a reason.
  const boostKey = generatePrivateKey()
  const boost = privateKeyToAccount(boostKey).address
  await expect(agentTool.ask(server, agentKey, '50.01', 'a lot', boost)).rejects.toMatchObject({
    message: 'Ask for at most $50, ten times the budget.',
  })
  await expect(agentTool.ask(server, agentKey, '10', '  ', boost)).rejects.toMatchObject({
    message: 'Give a reason of 1 to 120 characters.',
  })
  await expect(agentTool.ask(server, agentKey, '10', 'x'.repeat(121), boost)).rejects.toMatchObject(
    { message: 'Give a reason of 1 to 120 characters.' },
  )
  await expect(agentTool.ask(server, agentKey, '10', 'reuse', agent)).rejects.toMatchObject({
    message: 'This key was used before. Make a new key.',
  })
  const asked = await agentTool.ask(server, agentKey, '10', 'rent a GPU for a day', boost)
  pot = await call(`/pots/${id}`)
  expect(pot.proposals.find((p) => p.id === asked.id)).toMatchObject({
    kind: 'boost',
    by: agent,
    detail: { agent: 'Claude', key: boost, amount: '10', reason: 'rent a GPU for a day' },
  })
  expect(pot.agents[0]!.boosts).toEqual([
    expect.objectContaining({ key: boost, status: 'asked', amount: '10' }),
  ])
  expect((await agentTool.status(server, agentKey)).asks).toEqual([
    expect.objectContaining({ id: asked.id, status: 'asked' }),
  ])
  pot = await approveBoth(pot, ana, bea, asked.id)
  expect(pot.agents[0]!.boosts).toEqual([
    expect.objectContaining({ key: boost, status: 'active', remaining: '10000000' }),
  ])

  // The budget has less than $4 left, so the boost key pays $8. The budget key stays as it was.
  wallet.boosts.push({ key: boostKey, address: boost })
  const leftBefore = (await agentTool.status(server, agentKey)).remaining
  const extra = await agentTool.pay(wallet, shop, '8')
  expect(extra).toMatchObject({ key: boost, boost: true })
  expect(await balanceOf(shop)).toBe(9_000_000n)
  await Bun.sleep(2600)
  const after = await agentTool.status(server, agentKey)
  expect(after.remaining).toBe(leftBefore)
  expect(after.boosts).toEqual([expect.objectContaining({ key: boost, status: 'active' })])

  // A member revokes the agent: one request for each key that can still sign.
  pot = await call(`/pots/${id}/proposals`, {
    ...as(bea, id),
    kind: 'revoke',
    agent: made.pairing.id,
  })
  const revokes = pot.proposals.filter((p) => p.kind === 'revoke' && p.status === 'open')
  expect(revokes.map((p) => (p.detail as RevokeDetail).key).sort()).toEqual([agent, boost].sort())
  // The same request again is refused while it is open.
  await expect(
    call(`/pots/${id}/proposals`, { ...as(bea, id), kind: 'revoke', agent: made.pairing.id }),
  ).rejects.toMatchObject({ status: 409 })
  // While the revoke waits, the agent cannot ask for more.
  await expect(
    agentTool.ask(
      server,
      agentKey,
      '1',
      'one more',
      privateKeyToAccount(generatePrivateKey()).address,
    ),
  ).rejects.toMatchObject({ message: 'The members are revoking this agent.' })
  for (const revoke of revokes) pot = await approveBoth(pot, ana, bea, revoke.id)
  expect(pot.agents[0]).toMatchObject({ status: 'revoked', boosts: [] })
  for (const key of [agent, boost])
    expect(
      await Actions.accessKey.getMetadata(client, { account: pot.address!, accessKey: key }),
    ).toMatchObject({ isRevoked: true })

  // The agent can pay nothing now, and Tempo refuses the key if it tries.
  await expect(agentTool.pay(wallet, shop, '0.5')).rejects.toMatchObject({ code: 'limit' })
  await expect(
    client.sendTransactionSync({
      account: access,
      calls: [Actions.token.transfer.call({ token: ousd, to: shop, amount: parseUnits('0.5', 6) })],
    } as never),
  ).rejects.toThrow()
  expect(await balanceOf(shop)).toBe(9_000_000n)
  expect((await agentTool.status(server, agentKey)).status).toBe('revoked')
}, 300_000)

test.skipIf(Boolean(remote))(
  'a pairing link is answered once, in time, with a proof of the key',
  async () => {
    const { ana, bea, id, creatorToken } = await pot2(false)
    const pairing = (body: object = {}) =>
      call<Pot & { pairing: { id: string; code: string } }>(`/pots/${id}/agents`, {
        ...as(ana, id),
        name: 'Claude',
        amount: '5',
        period: 86_400,
        days: 7,
        ...body,
      })

    // The member's numbers are checked when the link is made.
    await expect(pairing({ period: 3600 })).rejects.toMatchObject({
      message: 'Pick a day or a week.',
    })
    await expect(pairing({ days: 365 })).rejects.toMatchObject({ message: 'Pick 7, 30, 90 days.' })
    await expect(pairing({ amount: 5 })).rejects.toMatchObject({
      message: 'Send the amount as text, such as "12.50".',
    })
    await expect(pairing({ token: zeroAddress })).rejects.toMatchObject({
      message: 'The pot does not hold that currency.',
    })
    await expect(pairing({ memberToken: 'wrong' })).rejects.toMatchObject({ code: 'token' })

    const { code } = (await pairing({ token: alpha })).pairing
    const agentKey = generatePrivateKey()
    const agent = privateKeyToAccount(agentKey).address

    // An unknown code is refused.
    await expect(
      call('/agents/pair', { code: 'nosuchcode', ...(await proofBy(agentKey)) }),
    ).rejects.toMatchObject({ status: 404, message: stale })
    // A proof by another key is refused.
    await expect(
      call('/agents/pair', { code, ...(await proofBy(generatePrivateKey(), agent)) }),
    ).rejects.toMatchObject({ status: 403, message: 'This is not the signature of this key.' })
    // A member's token is no proof of an agent's key, and neither is a member's passkey.
    await expect(
      call('/agents/pair', { code, key: ana.address, ...as(ana, id) }),
    ).rejects.toMatchObject({ status: 403, message: 'Sign this request with the agent key.' })
    const { challenge } = await call<{ challenge: `0x${string}` }>('/challenge', {})
    await expect(
      call('/agents/pair', {
        code,
        key: ana.address,
        challenge,
        signature: await ana.key.sign({ hash: signInHash(challenge) }),
      }),
    ).rejects.toMatchObject({ status: 403, message: 'Sign with a secp256k1 key.' })
    // The agent routes take no member token either.
    for (const path of ['/agents/status', '/agents/ask'])
      await expect(call(path, { key: ana.address, ...as(ana, id) })).rejects.toMatchObject({
        status: 403,
        message: 'Sign this request with the agent key.',
      })
    // A key that is no agent's gets nothing.
    await expect(agentTool.status(server, agentKey)).rejects.toMatchObject({
      message: 'This key is not the key of an agent.',
    })

    // A link lasts 30 minutes. The refused tries above did not use it up.
    const now = Date.now()
    setSystemTime(new Date(now + 31 * 60_000))
    try {
      await expect(agentTool.pair(server, code, agentKey)).rejects.toMatchObject({ message: stale })
    } finally {
      setSystemTime()
    }
    // A link that ran out leaves the pot's view.
    expect((await call(`/pots/${id}`)).agents).toEqual([
      expect.objectContaining({ status: 'pairing' }),
    ])
    setSystemTime(new Date(now + 31 * 60_000))
    try {
      expect((await call(`/pots/${id}`)).agents).toEqual([])
    } finally {
      setSystemTime()
    }

    // A pot with an agent whose key can still sign is not deleted: the key would outlive it.
    const live = (await pairing()).pairing
    db.run(
      "UPDATE agents SET status = 'active', key = ?, expiry = ? WHERE id = ?",
      agent,
      Math.floor(Date.now() / 1000) + 86_400,
      live.id,
    )
    await expect(call(`/pots/${id}/delete`, { creatorToken })).rejects.toMatchObject({
      status: 409,
      message: 'An agent of this pot still holds a key. Revoke it first.',
    })
    // An agent with no key on Tempo is revoked at once, with no request.
    const waiting = (await pairing()).pairing
    const revoked = await call(`/pots/${id}/proposals`, {
      ...as(bea, id),
      kind: 'revoke',
      agent: waiting.id,
    })
    expect(revoked.agents.find((a) => a.id === waiting.id)).toMatchObject({ status: 'revoked' })
    expect(revoked.proposals).toEqual([])
    db.run("UPDATE agents SET status = 'revoked' WHERE id = ?", live.id)
    await call(`/pots/${id}/delete`, { creatorToken })
    expect(db.get('SELECT count(*) AS n FROM agents WHERE pot_id = ?', id)).toEqual({ n: 0 })
  },
  60_000,
)

test('a device rebuilds each field of a request for an agent key', () => {
  const pot = { config: null, network: 'testnet' } as unknown as Pot
  const key = privateKeyToAccount(generatePrivateKey()).address
  const other = privateKeyToAccount(generatePrivateKey()).address
  const budget: BudgetDetail = {
    agent: 'Claude',
    key,
    token: ousd,
    amount: '5',
    period: 86_400,
    expiry: 1_900_000_000,
  }
  const boost: BoostDetail = {
    agent: 'Claude',
    key,
    token: ousd,
    amount: '60',
    reason: 'rent a GPU for a day',
    expiry: 1_900_000_000,
  }
  const revoke: RevokeDetail = { agent: 'Claude', key }
  const proposal = (kind: Proposal['kind'], detail: Proposal['detail']) =>
    ({ kind, detail }) as Proposal
  const wire = (kind: 'budget' | 'boost' | 'revoke', detail: Proposal['detail']) => ({
    calls: [keychainCall(kind, detail as BudgetDetail)],
  })

  // The request that the detail describes matches.
  expect(matches(pot, proposal('budget', budget), wire('budget', budget))).toBe(true)
  expect(matches(pot, proposal('boost', boost), wire('boost', boost))).toBe(true)
  expect(matches(pot, proposal('revoke', revoke), wire('revoke', revoke))).toBe(true)

  // A request that differs from the detail in any field does not.
  for (const changed of [
    { key: other },
    { token: alpha },
    { amount: '5.01' },
    { period: 604_800 },
    { expiry: 1_900_000_001 },
  ])
    expect(
      matches(pot, proposal('budget', budget), wire('budget', { ...budget, ...changed })),
    ).toBe(false)
  for (const changed of [{ key: other }, { token: alpha }, { amount: '61' }, { expiry: 1 }])
    expect(matches(pot, proposal('boost', boost), wire('boost', { ...boost, ...changed }))).toBe(
      false,
    )
  expect(matches(pot, proposal('revoke', revoke), wire('revoke', { ...revoke, key: other }))).toBe(
    false,
  )

  // A boost is a one-time limit. The same key and amount with a period is a budget, not a boost.
  expect(matches(pot, proposal('boost', boost), wire('budget', { ...boost, period: 86_400 }))).toBe(
    false,
  )
  // A budget request cannot pass as a revoke of the same key, nor carry a second call.
  expect(matches(pot, proposal('revoke', revoke), wire('budget', budget))).toBe(false)
  expect(
    matches(pot, proposal('budget', budget), {
      calls: [...wire('budget', budget).calls, ...wire('revoke', revoke).calls],
    }),
  ).toBe(false)
  // A detail that cannot be encoded matches nothing.
  expect(
    matches(pot, proposal('budget', { ...budget, key: 'Claude' as never }), wire('budget', budget)),
  ).toBe(false)
})

test("an agent's request reads the same on the page, in a preview and in the chat", () => {
  const key = '0x00000000000000000000000000000000000a3f2a' as const
  const at = 1_800_000_000_000
  const pot = {
    id: 'pot',
    name: 'Agents',
    status: 'open',
    threshold: 2,
    balance: '0',
    members: [],
    proposals: [
      {
        id: 'budget',
        kind: 'budget',
        status: 'open',
        approvals: [],
        createdAt: at,
        detail: {
          agent: 'Claude',
          key,
          token: ousd,
          amount: '5',
          period: 86_400,
          expiry: at / 1000 + 30 * 86_400 + 40,
        },
      },
      {
        id: 'boost',
        kind: 'boost',
        status: 'sent',
        approvals: [],
        createdAt: at,
        detail: { agent: 'Claude', key, token: ousd, amount: '60', reason: 'rent a GPU for a day' },
      },
      {
        id: 'revoke',
        kind: 'revoke',
        status: 'open',
        approvals: [],
        createdAt: at,
        detail: { agent: 'Claude', key },
      },
    ],
  } as unknown as Pot
  expect(cardOf(pot, 'budget').title).toBe('Give Claude $5 a day in OUSD, for 30 days')
  expect(cardOf(pot, 'boost')).toEqual({
    title: 'Claude asks for $60 once: rent a GPU for a day',
    text: 'Agents · Done.',
  })
  expect(cardOf(pot, 'revoke').title).toBe("Revoke Claude's key …3f2a")
  // Amounts read as people write them, and what is left never reads as more than it is.
  expect([cash('5'), cash('3.2'), cash('0.10'), cash('1250'), cash('0.000001')]).toEqual([
    '$5',
    '$3.20',
    '$0.10',
    '$1,250',
    '$0.000001',
  ])
  expect([left('3749235'), left('5000000'), left('9999')]).toEqual(['$3.74', '$5', '$0'])
})

test('an agent budget on a mainnet pot is in mainnet money and is prepared on mainnet', async () => {
  // A store of its own, on a server whose new pots are on mainnet. Tempo's mainnet is faked
  // live, so the pot can be made before the upgrade.
  const store = new Database(':memory:')
  store.exec(schema)
  const mainDb: Db = {
    all: (sql, ...params) => store.query(sql).all(...bind(params)) as never,
    get: (sql, ...params) => store.query(sql).get(...bind(params)) as never,
    run: (sql, ...params) => void store.query(sql).run(...bind(params)),
  }
  const main = new Hono().route(
    '/api',
    createApi(mainDb, { network: 'mainnet', live: async () => true }),
  )
  const reach = ((input: RequestInfo | URL, init?: RequestInit) =>
    main.fetch(new Request(input, init))) as typeof fetch
  const mainServer: agentTool.Server = { url: 'http://pot.test', fetch: reach }
  const post = async <T = Pot>(path: string, body: unknown): Promise<T> => {
    const response = await reach(`http://pot.test/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = (await response.json()) as { error?: string }
    if (!response.ok) throw Object.assign(new Error(json.error), { status: response.status })
    return json as T
  }

  const ana = person('Ana')
  const { id, creatorToken } = await post<{ id: string; creatorToken: string }>('/pots', {
    member: ana.member,
    name: 'Real',
  })
  const { challenge } = await post<{ challenge: `0x${string}` }>('/challenge', {
    address: ana.address,
  })
  const { tokens } = await post<{ tokens: Record<string, string> }>('/tokens', {
    address: ana.address,
    challenge,
    signature: await ana.key.sign({ hash: signInHash(challenge) }),
  })
  Object.assign(ana.tokens, tokens)
  const pot = await post(`/pots/${id}/seal`, { threshold: 1, creatorToken })
  expect(pot.network).toBe('mainnet')

  // A budget is in a currency of the pot's network: alphaUSD is testnet's alone.
  const budget = { ...as(ana, id), name: 'Claude', amount: '5', period: 86_400, days: 30 }
  await expect(post(`/pots/${id}/agents`, { ...budget, token: alpha })).rejects.toMatchObject({
    message: 'The pot does not hold that currency.',
  })
  const usdce = currenciesOn('mainnet').find((c) => c.symbol === 'USDC.e')!
  const made = await post<Pot & { pairing: { id: string; code: string } }>(`/pots/${id}/agents`, {
    ...budget,
    token: usdce.token,
  })
  expect(made.agents[0]).toMatchObject({ status: 'pairing', token: usdce.token })

  // The budget's request is prepared by the mainnet client, never by the testnet one. The
  // fake node refuses, as mainnet does before the upgrade, and the refusal is clean: no
  // request is made, and the pairing link can be answered again.
  const asked: string[] = []
  const real = {
    mainnet: chain.clients.mainnet.prepareTransactionRequest,
    testnet: chain.clients.testnet.prepareTransactionRequest,
  }
  for (const network of ['mainnet', 'testnet'] as const)
    chain.clients[network].prepareTransactionRequest = (async () => {
      asked.push(network)
      throw new Error('The node does not know this account.')
    }) as never
  try {
    await expect(
      agentTool.pair(mainServer, made.pairing.code, generatePrivateKey()),
    ).rejects.toMatchObject({
      message: 'Tempo could not prepare this. Add money to the pot so it can pay the fee.',
    })
  } finally {
    chain.clients.mainnet.prepareTransactionRequest = real.mainnet
    chain.clients.testnet.prepareTransactionRequest = real.testnet
  }
  expect(asked).toEqual(['mainnet'])
  expect(mainDb.all('SELECT id FROM proposals WHERE pot_id = ?', id)).toEqual([])
  expect(
    mainDb.get<{ code: string; key: string | null }>(
      'SELECT code, key FROM agents WHERE id = ?',
      made.pairing.id,
    ),
  ).toEqual({ code: made.pairing.code, key: null })

  // A device of a mainnet pot signs no limit in a token that only testnet has, and a device of
  // a testnet pot none in a token that only mainnet has.
  const key = privateKeyToAccount(generatePrivateKey()).address
  const detail = (token: `0x${string}`): BudgetDetail => ({
    agent: 'Claude',
    key,
    token,
    amount: '5',
    period: 86_400,
    expiry: 1_900_000_000,
  })
  const asks = (network: string, token: `0x${string}`) =>
    matches(
      { config: null, network } as unknown as Pot,
      { kind: 'budget', detail: detail(token) } as Proposal,
      { calls: [keychainCall('budget', detail(token))] },
    )
  expect(asks('mainnet', usdce.token)).toBe(true)
  expect(asks('mainnet', ousd)).toBe(true)
  expect(asks('mainnet', alpha)).toBe(false)
  expect(asks('testnet', usdce.token)).toBe(false)
  expect(asks('testnet', alpha)).toBe(true)
})

test('the agent tool signs on the network of its pot', () => {
  const wallet = (network?: 'testnet' | 'mainnet'): agentTool.Wallet => ({
    server: 'http://pot.test',
    pot: { id: 'pot', name: 'Pot', address: zeroAddress, ...(network ? { network } : {}) },
    agentId: 'agent',
    token: ousd,
    key: generatePrivateKey(),
    boosts: [],
  })
  const budget = { expiry: 1_900_000_000, amount: '5', period: 86_400 }
  const storeOf = (w: agentTool.Wallet) => agentTool.tempoStore(w, budget)['tempo-cli.store'].state

  // A mainnet pot: Tempo's mainnet is chain 4217, for the client, the Tempo CLI and its key.
  const real = wallet('mainnet')
  expect(agentTool.chainIdOf(real)).toBe(4217)
  expect(agentTool.clientOf(real).chain.id).toBe(4217)
  expect(storeOf(real).chainId).toBe(4217)
  expect(storeOf(real).accessKeys[0]!.chainId).toBe(4217)

  // A testnet pot, and a wallet from before pots had a network, sign on Moderato.
  for (const test of [wallet('testnet'), wallet()]) {
    expect(agentTool.chainIdOf(test)).toBe(42431)
    expect<number>(agentTool.clientOf(test).chain.id).toBe(42431)
    expect(storeOf(test).chainId).toBe(42431)
  }
})
