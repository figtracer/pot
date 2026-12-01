// Drives the server through a pot's whole life on Tempo testnet, with
// headless passkey-type keys in place of members' devices.
//
// It needs the network and the testnet faucet: `bun test`.

import { Database } from 'bun:sqlite'
import { expect, setSystemTime, test } from 'bun:test'
import { Hono } from 'hono'
import { Account, createClient, P256 } from 'viem/tempo'
import { createApi, type Db, schema } from '../server/app'
import { withCard } from '../server/card'
import * as chain from '../server/chain'
import { signInHash } from '../shared/signin'
import { decode } from '../shared/wire'
import type { Pot, Proposal, Receipt } from '../shared/types'

// Set POT_URL to test a running server, such as `wrangler dev`, in place of
// the in-process one.
const remote = process.env.POT_URL
process.env.POT_DB = ':memory:'
const local = remote ? null : (await import('../server/index')).default
const send = (request: Request) => (remote ? fetch(request) : local!.fetch(request))

const token = '0x20c0000000000000000000006a37DA5C996874BE'
const client = createClient({ feeToken: token, testnet: true })

/** Makes the function that calls one server. With `text`, that exact body is posted. */
const calls = (send: (request: Request) => Response | Promise<Response>) =>
  async function call<T = Pot>(path: string, body?: unknown, text?: string): Promise<T> {
    const posted = text ?? (body ? JSON.stringify(body) : undefined)
    const response = await send(
      new Request(`${remote ?? 'http://pot.test'}/api${path}`, {
        method: posted === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: posted,
      }),
    )
    const json = (await response.json()) as { error?: string; code?: string }
    // A refusal keeps its status and its code, so a test can tell one refusal from another.
    if (!response.ok)
      throw Object.assign(new Error(json.error), { status: response.status, code: json.code })
    return json as T
  }

const call = calls(send)

function person(name: string) {
  const key = Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), {
    origin: 'http://pot.test',
    rpId: 'pot.test',
  })
  const member = {
    name,
    address: key.address,
    credentialId: name,
    publicKey: key.publicKey,
    kind: 'local',
  }
  // The token the server gave this person in each pot, by pot id, when their key signed in.
  return { key, member, address: key.address, tokens: {} as Record<string, string> }
}

type Person = ReturnType<typeof person>

/** Opens a pot as its first member. The answer carries the creator's token and no other. */
async function open(who: Person, pot: object, via = call) {
  const made = await via<{ id: string; creatorToken: string }>('/pots', {
    member: who.member,
    ...pot,
  })
  expect(Object.keys(made).sort()).toEqual(['creatorToken', 'id'])
  return made
}

/** Joins a pot's lobby, or asks to join an open pot. The answer is the pot, with no token. */
async function join(id: string, who: Person, via = call, member: object = who.member) {
  const pot = await via(`/pots/${id}/members`, member)
  expect(pot).not.toHaveProperty('memberToken')
  return pot
}

/** What a member's request carries: who acts, and the token that proves it. */
const as = (who: Person, id: string) => ({ by: who.address, memberToken: who.tokens[id] })

/** The tokens of these people that a value from the server shows. None should ever show. */
const shown = (value: unknown, ...people: Person[]) =>
  people.flatMap((p) => Object.values(p.tokens)).filter((t) => JSON.stringify(value).includes(t))

/** Asks for a sign-in challenge for a person's key. */
const challenge = async (who: Person, via = call) =>
  (await via<{ challenge: `0x${string}` }>('/challenge', { address: who.address })).challenge

/** A person's answer to a sign-in challenge. */
const signIn = (who: Person, asked: `0x${string}`) => who.key.sign({ hash: signInHash(asked) })

/**
 * Signs a person in with their key, which is the one way to a token. The person keeps the
 * token of each pot they are in, and the answer is returned as it came.
 */
async function prove(who: Person, via = call) {
  const asked = await challenge(who, via)
  const { tokens } = await via<{ tokens: Record<string, string> }>('/tokens', {
    address: who.address,
    challenge: asked,
    signature: await signIn(who, asked),
  })
  Object.assign(who.tokens, tokens)
  return tokens
}

const sign = (proposal: Proposal, who: Person) =>
  client.signTransaction({ ...decode(proposal.wire!), account: who.key })

async function approve(pot: Pot, who: Person, via = call) {
  const proposal = pot.proposals.find((p) => p.status === 'open')!
  const next = await via(`/proposals/${proposal.id}/approvals`, {
    address: who.address,
    signature: await sign(proposal, who),
  })
  // A submission that Tempo refuses says why, so a rare failure can be traced.
  const after = next.proposals.find((p) => p.id === proposal.id)
  if (after?.status === 'failed') throw new Error(`Tempo refused the proposal: ${after.error}`)
  return next
}

test('a pot pays, gains a member and loses one', async () => {
  const [ana, bruno, carla, dana] = ['Ana', 'Bruno', 'Carla', 'Dana'].map(person) as [
    Person,
    Person,
    Person,
    Person,
  ]

  // Only a demo pot takes test money.
  const real = await open(ana, { name: 'Real pot' })
  await expect(call(`/pots/${real.id}/fund`, {})).rejects.toThrow('Only a demo pot')

  const { id, creatorToken } = await open(ana, { name: 'Lisbon trip', demo: true })
  await join(id, bruno)
  let pot = await join(id, carla)
  // To open a pot or to join one gave nobody a token. Each key signs in for its own.
  for (const who of [ana, bruno, carla]) await prove(who)
  expect(pot.status).toBe('lobby')
  expect(pot.address).toBeNull()

  await expect(call(`/pots/${id}/seal`, { threshold: 2, creatorToken: 'wrong' })).rejects.toThrow()
  pot = await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  expect(pot.status).toBe('open')
  expect(pot.address).toMatch(/^0x/)

  pot = await call(`/pots/${id}/fund`, {})

  // A second press right after the first must work too.

  pot = await call(`/pots/${id}/fund`, {})
  expect(BigInt(pot.balance!)).toBeGreaterThan(0n)

  // A payment needs two of the three members.
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',
    ...as(ana, id),
    to: dana.address,
    amount: '12.50',
    memo: 'dinner',
  })

  // An approval is kept only when it is that member's signature of that request. Junk under
  // a member's address is refused, and so is one member's signature under another's address.
  const dinner = pot.proposals[0]!
  const notTheirs = 'This is not the approval of this member for this request.'
  const anaForDinner = await sign(dinner, ana)
  await expect(
    call(`/proposals/${dinner.id}/approvals`, { address: ana.address, signature: '0xdeadbeef' }),
  ).rejects.toThrow(notTheirs)
  await expect(
    call(`/proposals/${dinner.id}/approvals`, { address: bruno.address, signature: anaForDinner }),
  ).rejects.toThrow(notTheirs)
  expect((await call(`/pots/${id}`)).proposals[0]!.approvals).toEqual([])

  // A signature is good for one purpose. The approval of a request does not sign a member in.
  const tokens = (signature: string, asked: string) =>
    call<{ tokens: Record<string, string> }>('/tokens', {
      address: ana.address,
      challenge: asked,
      signature,
    })
  await expect(tokens(anaForDinner, await challenge(ana))).rejects.toThrow(
    'This is not the signature of this key.',
  )
  // The answer to a sign-in challenge does not approve a request. That holds when the
  // challenge is the approval digest itself, which is what a bad server would send: the key
  // signs the sign-in hash of the bytes, never the bytes.
  const asked = await challenge(ana)
  const signedIn = await signIn(ana, asked)
  const digest = await chain.approvalDigest(dinner.wire!)
  for (const signature of [signedIn, await signIn(ana, digest)])
    await expect(
      call(`/proposals/${dinner.id}/approvals`, { address: ana.address, signature }),
    ).rejects.toThrow(notTheirs)
  expect((await call(`/pots/${id}`)).proposals[0]!.approvals).toEqual([])
  // The same answer signs Ana in: she gets the token of each pot she is in.
  expect(await tokens(signedIn, asked)).toEqual({
    tokens: { [real.id]: ana.tokens[real.id]!, [id]: ana.tokens[id]! },
  })

  // The refusals took nobody's place: the real approvals still land the payment.
  pot = await approve(pot, carla)
  expect(pot.proposals[0]!.status).toBe('open')
  pot = await approve(pot, ana)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.proposals[0]!.approvals).toEqual([carla.address, ana.address])
  const paid = await client.token.getBalance({ account: dana.address, token })
  expect(paid.amount).toBe(12_500_000n)

  // The receipt says what Tempo recorded: the block, and the fee in the payment's currency.
  const receipt = await call<Receipt>(`/proposals/${pot.proposals[0]!.id}/receipt`)
  expect(receipt).toMatchObject({ hash: pot.proposals[0]!.txHash, ok: true })
  expect(receipt.block).toBeGreaterThan(0)
  expect(receipt.at).toBeGreaterThan(0)
  expect(receipt.fee!.token.toLowerCase()).toBe(token.toLowerCase())
  expect(BigInt(receipt.fee!.amount)).toBeGreaterThan(0n)

  // The pot holds two currencies, and a payment can use either of them.

  expect(pot.balances).toHaveLength(2)

  const alpha = '0x20c0000000000000000000000000000000000001'

  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',

    ...as(bruno, id),

    to: dana.address,

    amount: '3',

    token: alpha,
  })

  // A signature a member made for one request does not approve another one.

  await expect(
    call(`/proposals/${pot.proposals[0]!.id}/approvals`, {
      address: ana.address,
      signature: anaForDinner,
    }),
  ).rejects.toThrow(notTheirs)

  pot = await approve(pot, bruno)

  expect(pot.proposals[0]!.approvals).toEqual([bruno.address])

  pot = await approve(pot, ana)

  expect(pot.proposals[0]!.status).toBe('sent')

  const inAlpha = await client.token.getBalance({ account: dana.address, token: alpha })

  expect(inAlpha.amount).toBe(3_000_000n)

  // Any member can repaint the pot, and nobody else can.

  pot = await call(`/pots/${id}/color`, { ...as(carla, id), color: 'sky' })

  expect(pot.color).toBe('sky')

  await expect(call(`/pots/${id}/color`, { by: dana.address, color: 'rose' })).rejects.toThrow()

  // Dana asks to join, and the members approve the update. Her key signs in for a token,
  // which is not a member's until then.
  pot = await join(id, dana)
  expect(pot.members.find((m) => m.name === 'Dana')!.status).toBe('pending')
  await prove(dana)
  await expect(call(`/pots/${id}/color`, { ...as(dana, id), color: 'rose' })).rejects.toThrow(
    'Only members can repaint the pot.',
  )
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'add',
    ...as(bruno, id),
    member: dana.address,
  })
  pot = await approve(pot, bruno)
  pot = await approve(pot, carla)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.members.filter((m) => m.status === 'active')).toHaveLength(4)

  // The new member can approve at the new version, and the address is the same. The token
  // she signed in for while she waited is a member's token now.
  const address = pot.address
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'remove',
    ...as(dana, id),
    member: ana.address,
  })
  pot = await approve(pot, dana)
  pot = await approve(pot, bruno)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.members.map((m) => m.name)).toEqual(['Bruno', 'Carla', 'Dana'])
  expect(pot.address).toBe(address)

  // A removed member's approval no longer counts, and neither does her token.
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',
    ...as(dana, id),
    to: ana.address,
    amount: '1',
  })
  await expect(approve(pot, ana)).rejects.toThrow('Only members can approve.')
  await expect(call(`/pots/${id}/color`, { ...as(ana, id), color: 'rose' })).rejects.toThrow(
    'Only members can repaint the pot.',
  )

  // A sign-in gives her no token for the pot she left.
  const old = ana.tokens[id]
  expect(Object.keys(await prove(ana))).toEqual([real.id])

  // A removed member who asks again is one row, whatever the case of the address they send.
  // The row has a new token, once her key signs in for it.
  pot = await join(id, ana, call, { ...ana.member, address: ana.address.toLowerCase() })
  expect(pot.members.filter((m) => m.name === 'Ana')).toEqual([
    { address: ana.address, name: 'Ana', weight: 1, status: 'pending', kind: 'local' },
  ])
  expect((await prove(ana))[id]).toMatch(/^[2-9a-z]{24,}$/)
  expect(ana.tokens[id]).not.toBe(old)

  // Through all of it, the pot never showed a token.
  expect(shown(await call(`/pots/${id}`), ana, bruno, carla, dana)).toEqual([])

  // Only the creator deletes the pot, and then it is gone for every member.
  await expect(call(`/pots/${id}/delete`, { creatorToken: 'wrong' })).rejects.toThrow(
    'Only the person who opened the pot can delete it.',
  )
  await call(`/pots/${id}/delete`, { creatorToken })
  await expect(call(`/pots/${id}`)).rejects.toThrow('No such pot.')
}, 120_000)

// The rest needs Tempo only to read a balance. Each test has its own server, so the limits
// it runs into are its own.
function server(options?: Parameters<typeof createApi>[1]) {
  const sqlite = new Database(':memory:')
  sqlite.exec(schema)
  const bind = (params: unknown[]) => params as never[]
  const db: Db = {
    all: (sql, ...params) => sqlite.query(sql).all(...bind(params)) as never,
    get: (sql, ...params) => sqlite.query(sql).get(...bind(params)) as never,
    run: (sql, ...params) => void sqlite.query(sql).run(...bind(params)),
  }
  const app = new Hono().route('/api', createApi(db, options))
  return { db, call: calls((request) => app.fetch(request)) }
}

test('a wrong request is refused by name, and leaves nothing behind', async () => {
  const { db, call } = server()
  const [ana, bruno, carla] = ['Ana', 'Bruno', 'Carla'].map(person) as [Person, Person, Person]

  // A body that is not a JSON object is a refusal, not a server error.
  for (const text of ['{not json', '', 'null', '[]', '"hi"'])
    await expect(call('/pots', undefined, text)).rejects.toThrow('Send a JSON object.')
  await expect(call('/pots', { name: 'x'.repeat(70_000), member: ana.member })).rejects.toThrow(
    'The request is too large.',
  )

  // A refused create leaves no pot.
  await expect(
    call('/pots', { name: 'Orphan', member: { ...ana.member, address: [ana.address] } }),
  ).rejects.toThrow('The key address is not valid.')
  expect(db.all('SELECT id FROM pots')).toEqual([])

  // An address is stored in one form, whatever the case it came in.
  const { id, creatorToken } = await open(
    ana,
    { name: 'Rent', member: { ...ana.member, address: ana.address.toLowerCase() } },
    call,
  )
  await join(id, bruno, call)
  let pot = await join(id, carla, call)
  expect(pot.members.map((m) => m.address)).toEqual([ana.address, bruno.address, carla.address])
  await prove(ana, call)

  // A missing or odd `by` is nobody. A glaze is one of the listed names only.
  for (const by of [undefined, 'garbage', 5, [ana.address]])
    await expect(call(`/pots/${id}/color`, { color: 'sky', by })).rejects.toThrow(
      'Only members can repaint the pot.',
    )
  for (const color of ['__proto__', 'constructor', 'toString'])
    await expect(call(`/pots/${id}/color`, { color, ...as(ana, id) })).rejects.toThrow(
      'Pick one of the glazes.',
    )

  // A weight counts whatever the case of its address, and the weights are an object.
  await expect(
    call(`/pots/${id}/seal`, { threshold: 1, creatorToken, weights: [3, 2, 2] }),
  ).rejects.toThrow('Send the weights as an object')
  pot = await call(`/pots/${id}/seal`, {
    threshold: 4,
    creatorToken,
    weights: { [ana.address.toLowerCase()]: 3, [bruno.address]: 2 },
  })
  expect(pot.members.map((m) => m.weight)).toEqual([3, 2, 1])

  // A wrong field gets an answer about that field, not the one about the fee.
  const pay = (extra: object) =>
    call(`/pots/${id}/proposals`, {
      kind: 'pay',
      ...as(ana, id),
      to: bruno.address,
      amount: '1',
      ...extra,
    })
  await expect(pay({ amount: 1.5 })).rejects.toThrow('Send the amount as text')
  await expect(pay({ to: [bruno.address] })).rejects.toThrow('The recipient address is not valid.')
  await expect(pay({ token: 7 })).rejects.toThrow('The currency address is not valid.')
  await expect(pay({ token: 'abc' })).rejects.toThrow('The pot does not hold that currency.')
  await expect(call(`/pots/${id}/proposals`, { kind: 'remove', ...as(ana, id) })).rejects.toThrow(
    'The member address is not valid.',
  )

  // Refused requests do not use up a member's turns. After more of them than the limit, a
  // valid one still goes to Tempo, which turns it down only because the pot is empty.
  for (let i = 0; i < 35; i++)
    await expect(pay({ amount: 'much' })).rejects.toThrow('Enter an amount such as 12.50.')
  await expect(pay({})).rejects.toThrow('Tempo could not prepare this.')
}, 60_000)

test('requests to join cannot fill a pot, and every open request shows', async () => {
  const { db, call } = server()
  const [ana, bruno] = ['Ana', 'Bruno'].map(person) as [Person, Person]
  const { id, creatorToken } = await open(ana, { name: 'Rent' }, call)
  await join(id, bruno, call)
  await prove(ana, call)
  let pot = await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  const waiting = () => pot.members.filter((m) => m.status === 'pending').map((m) => m.name)

  // A store from before addresses had one form can hold a removed member in lower case.
  // When that person asks again, the old row goes.
  db.run(
    "UPDATE members SET status = 'removed', address = lower(address) WHERE pot_id = ? AND name = 'Bruno'",
    id,
  )
  pot = await join(id, bruno, call)
  expect(db.all("SELECT address, status FROM members WHERE name = 'Bruno'")).toEqual([
    { address: bruno.address, status: 'pending' },
  ])

  // Eight people can wait. The ninth is refused until a member turns one down.
  const guests = Array.from({ length: 8 }, (_, i) => person(`Guest ${i}`))
  for (const guest of guests.slice(0, 7)) pot = await join(id, guest, call)
  expect(waiting()).toHaveLength(8)
  await expect(call(`/pots/${id}/members`, guests[7]!.member)).rejects.toThrow(
    'Too many people are waiting to join.',
  )
  const reject = (member: string, by: Person) =>
    call(`/pots/${id}/members/reject`, { member, ...as(by, id) })
  await expect(reject(guests[0]!.address, guests[1]!)).rejects.toThrow(
    'Only members can turn down a request to join.',
  )
  await expect(reject(ana.address, ana)).rejects.toThrow('Nobody with this key asked to join.')
  pot = await reject(guests[0]!.address.toLowerCase(), ana)
  expect(waiting()).not.toContain('Guest 0')
  pot = await join(id, guests[7]!, call)
  expect(waiting()).toHaveLength(8)

  // One caller can ask 20 times in ten minutes, and the refusal says how long the wait is.
  for (let asked = 9; asked < 20; asked++) {
    await reject(guests[7]!.address, ana)
    await join(id, guests[7]!, call)
  }
  await reject(guests[7]!.address, ana)
  await expect(call(`/pots/${id}/members`, guests[7]!.member)).rejects.toThrow(
    'Too many requests. Try again in 10 minutes.',
  )

  // An open request stays in the view when 45 newer ones have closed.
  const store = (n: number, status: string) =>
    db.run(
      "INSERT INTO proposals (id, pot_id, kind, detail, wire, status, by, created_at) VALUES (?, ?, 'pay', ?, '{}', ?, ?, ?)",
      `request${n}`,
      id,
      JSON.stringify({ to: bruno.address, amount: '1', memo: '' }),
      status,
      ana.address,
      n,
    )
  store(0, 'open')
  for (let n = 1; n <= 45; n++) store(n, 'sent')
  pot = await call(`/pots/${id}`)
  expect(pot.proposals).toHaveLength(41)
  expect(pot.proposals[0]!.id).toBe('request45')
  expect(pot.proposals[40]).toMatchObject({ id: 'request0', status: 'open', wire: '{}' })
}, 60_000)

/** Stores an open request of a member. A real one needs money in the pot. */
const ask = (db: Db, id: string, proposalId: string, by: Person, to: Person) =>
  db.run(
    "INSERT INTO proposals (id, pot_id, kind, detail, wire, status, by, created_at) VALUES (?, ?, 'pay', ?, '{}', 'open', ?, 1)",
    proposalId,
    id,
    JSON.stringify({ to: to.address, amount: '1', memo: '' }),
    by.address,
  )

/**
 * The five requests that a member makes, each with the proof that a case gives. `asked` is
 * an open request of that member, and `waiting` is a person who asked to join.
 */
const requestsOf = (
  via: typeof call,
  id: string,
  asked: string,
  waiting: Person,
): Record<string, (proof: object) => Promise<Pot>> => ({
  propose: (proof) =>
    via(`/pots/${id}/proposals`, { kind: 'pay', to: waiting.address, amount: 'much', ...proof }),
  cancel: (proof) => via(`/proposals/${asked}/cancel`, proof),
  repaint: (proof) => via(`/pots/${id}/color`, { color: 'sky', ...proof }),
  'connect a chat': (proof) => via(`/pots/${id}/chat`, { chat: 'link', ...proof }),
  'turn down': (proof) => via(`/pots/${id}/members/reject`, { member: waiting.address, ...proof }),
})

/**
 * With the member's token, each of the five requests gets past the door. The amount is wrong
 * on purpose and these servers have no bot, so those two requests end at the next check.
 */
async function admitted(requests: ReturnType<typeof requestsOf>, proof: object, waiting: Person) {
  await expect(requests.propose!(proof)).rejects.toThrow('Enter an amount such as 12.50.')
  await expect(requests['connect a chat']!(proof)).rejects.toThrow('This link is old.')
  expect((await requests.repaint!(proof)).color).toBe('sky')
  expect((await requests.cancel!(proof)).proposals[0]).toMatchObject({ status: 'void' })
  const pot = await requests['turn down']!(proof)
  expect(pot.members.map((m) => m.name)).not.toContain(waiting.member.name)
  return pot
}

test("a request as a member needs that member's token", async () => {
  const { db, call } = server()
  const [ana, bruno, carla, dana, eve] = ['Ana', 'Bruno', 'Carla', 'Dana', 'Eve'].map(person) as [
    Person,
    Person,
    Person,
    Person,
    Person,
  ]
  const { id, creatorToken } = await open(ana, { name: 'Rent' }, call)
  await join(id, bruno, call)
  await join(id, carla, call)
  await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  // Ana has a second pot, Carla was removed, Dana waits to join and Eve is in a pot of her
  // own. Each of them signed in, so each holds every token that their key can get.
  const other = await open(ana, { name: 'Trip' }, call)
  const hers = await open(eve, { name: 'Elsewhere' }, call)
  const answer = await join(id, dana, call)
  for (const who of [ana, bruno, carla, dana, eve]) await prove(who, call)
  db.run(
    "UPDATE members SET status = 'removed' WHERE pot_id = ? AND address = ?",
    id,
    carla.address,
  )
  ask(db, id, 'asked', ana, bruno)
  const requests = requestsOf(call, id, 'asked', dana)
  // What the requests could change. The balance is left out: it comes from Tempo.
  const state = async () => {
    const { color, members, proposals } = await call(`/pots/${id}`)
    return { color, members, proposals }
  }
  const before = await state()

  // Ana's address is public. With it and no token, or a token that is not hers in this pot,
  // each request is refused with the code that tells her own device to prove its key.
  const notHers = {
    'no token': undefined,
    "another member's token": bruno.tokens[id],
    "a removed member's token": carla.tokens[id],
    'the token of someone who waits to join': dana.tokens[id],
    'her own token from another pot': ana.tokens[other.id],
    "an outsider's token": eve.tokens[hers.id],
    "the creator's token": creatorToken,
    'her token in a list': [ana.tokens[id]],
    'her token in an object': { token: ana.tokens[id] },
    nothing: null,
    'a number': 7,
    'an empty text': '',
  }
  for (const [name, request] of Object.entries(requests))
    for (const [what, memberToken] of Object.entries(notHers))
      await expect(
        request({ by: ana.address, memberToken }),
        `${name} with ${what}`,
      ).rejects.toMatchObject({ status: 403, code: 'token' })
  // The currency of a payment is `token`. Ana's token there proves nothing.
  await expect(requests.propose!({ by: ana.address, token: ana.tokens[id] })).rejects.toMatchObject(
    { status: 403, code: 'token' },
  )

  // Someone who is not an active member is refused as before, whatever token they hold. No
  // proof of a key would change that, so there is no code.
  for (const [name, request] of Object.entries(requests))
    for (const who of [eve, carla, dana])
      await expect(
        request({ by: who.address, memberToken: who.tokens[id] ?? who.tokens[hers.id] }),
        `${name} as ${who.member.name}`,
      ).rejects.toMatchObject({ status: 403, code: undefined })
  // A member with a token of their own cancels only their own request.
  await expect(requests.cancel!(as(bruno, id))).rejects.toThrow('Only the proposer can cancel.')

  // The refusals changed nothing. Then Ana's own token opens each door.
  expect(await state()).toEqual(before)
  const pot = await admitted(requests, as(ana, id), dana)
  expect(pot.members.map((m) => m.name)).toEqual(['Ana', 'Bruno'])

  // No view of the pot carries a token: not the pot, not its preview, not the sign-in lookup,
  // and not the answer that Dana got when she asked to join.
  for (const path of [`/pots/${id}`, `/pots/${id}/card`, '/credentials/Ana', '/credentials/Bruno'])
    expect(shown(await call(path), ana, bruno, carla, dana, eve)).toEqual([])
  expect(shown([pot, answer], ana, bruno, carla, dana, eve)).toEqual([])
}, 60_000)

test('to join under the address of another person gives no token', async () => {
  const { db, call } = server()
  const [ana, vera, wim, mallory] = ['Ana', 'Vera', 'Wim', 'Mallory'].map(person) as [
    Person,
    Person,
    Person,
    Person,
  ]
  const [guest, other] = ['Guest', 'Other guest'].map(person) as [Person, Person]
  const tokenOf = (who: Person) =>
    db.get<{ token: string | null }>(
      'SELECT token FROM members WHERE pot_id = ? AND address = ?',
      id,
      who.address,
    )!.token

  // Mallory has the link of Ana's lobby. Every address and public key is public, so she
  // joins under Vera's address before Vera does, and Vera's key becomes an owner.
  const { id, creatorToken } = await open(ana, { name: 'Rent' }, call)
  const squat = (victim: Person) =>
    call<Record<string, unknown>>(`/pots/${id}/members`, {
      ...victim.member,
      credentialId: 'mallory',
    })
  const view = async () => Object.keys(await call(`/pots/${id}`)).sort()
  // The answer is the pot as anyone sees it. It has no token, and neither has the store:
  // a request to join proves no key, so none is made for it.
  expect(Object.keys(await squat(vera)).sort()).toEqual(await view())
  expect(db.all('SELECT token FROM members')).toEqual([{ token: null }, { token: null }])
  await call(`/pots/${id}/seal`, { threshold: 1, creatorToken })
  // The pot is open now. She asks to join under Wim's address, and the members let "Wim" in.
  expect(Object.keys(await squat(wim)).sort()).toEqual(await view())
  db.run("UPDATE members SET status = 'active' WHERE pot_id = ? AND address = ?", id, wim.address)
  expect((await call(`/pots/${id}`)).members.map((m) => [m.name, m.status])).toEqual([
    ['Ana', 'active'],
    ['Vera', 'active'],
    ['Wim', 'active'],
  ])

  // Mallory signs in with the one key she has. It gets her the token of her own pot only.
  const hers = await open(mallory, { name: 'Elsewhere' }, call)
  expect(Object.keys(await prove(mallory, call))).toEqual([hers.id])

  for (const [victim, waiting, asked] of [
    [vera, guest, 'by-vera'],
    [wim, other, 'by-wim'],
  ] as const) {
    await join(id, waiting, call)
    ask(db, id, asked, victim, ana)
    const requests = requestsOf(call, id, asked, waiting)

    // She holds no token of the victim, and no request in the victim's name gets through.
    for (const [name, request] of Object.entries(requests))
      for (const memberToken of [undefined, mallory.tokens[hers.id], creatorToken])
        await expect(
          request({ by: victim.address, memberToken }),
          `${name} as ${victim.member.name}`,
        ).rejects.toMatchObject({ status: 403, code: 'token' })
    // She cannot sign in as the victim: her key's answer to the victim's challenge is not
    // the victim's signature, and a challenge for her own address is not the victim's.
    let asking = await challenge(victim, call)
    const tokens = (signature: string) =>
      call('/tokens', { address: victim.address, challenge: asking, signature })
    await expect(tokens(await signIn(mallory, asking))).rejects.toThrow(
      'This is not the signature of this key.',
    )
    asking = await challenge(mallory, call)
    await expect(tokens(await signIn(mallory, asking))).rejects.toThrow('This sign-in ran out.')
    // There is still no token to take.
    expect(tokenOf(victim)).toBeNull()

    // The victim holds the real key. It signs in, and then each request gets through.
    expect(await prove(victim, call)).toEqual({ [id]: tokenOf(victim)! })
    await admitted(requests, as(victim, id), waiting)
    expect(shown(await call(`/pots/${id}`), victim, mallory)).toEqual([])
  }
}, 60_000)

test('a key signs in for the tokens of its pots', async () => {
  const { db, call } = server()
  const [ana, bruno] = ['Ana', 'Bruno'].map(person) as [Person, Person]
  const first = await open(ana, { name: 'Rent' }, call)
  await join(first.id, bruno, call)
  const second = await open(ana, { name: 'Trip' }, call)
  const left = await open(ana, { name: 'Left' }, call)
  db.run("UPDATE members SET status = 'removed' WHERE pot_id = ?", left.id)
  const tokens = (who: Person, asked: unknown, signature: unknown) =>
    call<{ tokens: Record<string, string> }>('/tokens', {
      address: who.address,
      challenge: asked,
      signature,
    })
  const ranOut = 'This sign-in ran out. Try again.'
  const notTheirs = 'This is not the signature of this key.'
  const repaint = (memberToken: unknown) =>
    call(`/pots/${first.id}/color`, { color: 'sky', by: ana.address, memberToken })

  // Nobody has a token before a key signs in. A store from before members had tokens is in
  // the same state. The server refuses Ana and names the reason, so her device can prove
  // its key.
  expect(db.all('SELECT DISTINCT token FROM members')).toEqual([{ token: null }])
  for (const memberToken of [undefined, null, '', 'null'])
    await expect(repaint(memberToken)).rejects.toMatchObject({ status: 403, code: 'token' })

  // A challenge is 32 random bytes, for a key address.
  let asked = await challenge(ana, call)
  expect(asked).toMatch(/^0x[0-9a-f]{64}$/)
  expect(await challenge(ana, call)).not.toBe(asked)
  for (const address of [undefined, 'garbage', 5, [ana.address]])
    await expect(call('/challenge', { address })).rejects.toThrow('The key address is not valid.')

  // Another key's signature does not sign Ana in. The try used the challenge up, so Ana's
  // own signature of it comes too late.
  await expect(tokens(ana, asked, await signIn(bruno, asked))).rejects.toThrow(notTheirs)
  await expect(tokens(ana, asked, await signIn(ana, asked))).rejects.toThrow(ranOut)

  // A challenge is for one address. Ana cannot answer Bruno's, under her name or under his.
  asked = await challenge(bruno, call)
  await expect(tokens(ana, asked, await signIn(ana, asked))).rejects.toThrow(ranOut)
  asked = await challenge(bruno, call)
  await expect(tokens(bruno, asked, await signIn(ana, asked))).rejects.toThrow(notTheirs)

  // A challenge that the server did not make is none, and so is a value that is not text.
  const made = `0x${'11'.repeat(32)}` as const
  for (const invented of [made, undefined, 5, [asked], { asked }])
    await expect(tokens(ana, invented, await signIn(ana, made))).rejects.toThrow(ranOut)

  // The key signs the sign-in hash. Its signature of the challenge itself is not an answer,
  // and neither is text that is no signature.
  asked = await challenge(ana, call)
  await expect(tokens(ana, asked, await ana.key.sign({ hash: asked }))).rejects.toThrow(notTheirs)
  for (const junk of ['0xdeadbeef', 'hello', undefined, 5, {}]) {
    asked = await challenge(ana, call)
    await expect(tokens(ana, asked, junk)).rejects.toThrow(notTheirs)
  }

  // A challenge lasts five minutes.
  asked = await challenge(ana, call)
  const late = await signIn(ana, asked)
  setSystemTime(new Date(Date.now() + 5 * 60_000))
  try {
    await expect(tokens(ana, asked, late)).rejects.toThrow(ranOut)
  } finally {
    setSystemTime()
  }
  // None of the refusals made a token.
  expect(db.all('SELECT DISTINCT token FROM members')).toEqual([{ token: null }])

  // Ana's own answer gets the token of each pot she is in, and none for the pot she left.
  // The tokens are made now, one for each pot. The address can come in any case.
  asked = await challenge(ana, call)
  const signature = await signIn(ana, asked)
  const given = (
    await call<{ tokens: Record<string, string> }>('/tokens', {
      address: ana.address.toLowerCase(),
      challenge: asked,
      signature,
    })
  ).tokens
  expect(Object.keys(given).sort()).toEqual([first.id, second.id].sort())
  for (const token of Object.values(given)) expect(token).toMatch(/^[2-9a-z]{24,}$/)
  expect(given[first.id]).not.toBe(given[second.id])
  // Bruno's key did not sign in, so his row still has none.
  expect(
    db.all(
      'SELECT name, token IS NULL AS none FROM members WHERE pot_id = ? ORDER BY name',
      first.id,
    ),
  ).toEqual([
    { name: 'Ana', none: 0 },
    { name: 'Bruno', none: 1 },
  ])
  // The answer worked once. The same answer is nothing the second time.
  await expect(tokens(ana, asked, signature)).rejects.toThrow(ranOut)

  // The token makes Ana a member in that pot, and only there.
  await expect(repaint(given[second.id])).rejects.toMatchObject({ status: 403, code: 'token' })
  expect((await repaint(given[first.id])).color).toBe('sky')
  // To sign in again changes no token: another device of the same passkey keeps its own.
  expect(await prove(ana, call)).toEqual(given)
  expect(shown(await call(`/pots/${first.id}`), ana)).toEqual([])

  // One caller gets 30 challenges and 30 answers in ten minutes.
  const flood = async (request: () => Promise<unknown>) => {
    const statuses = new Set<number | undefined>()
    for (let i = 0; i < 31; i++) await request().catch((error) => statuses.add(error.status))
    return statuses
  }
  expect(await flood(() => challenge(ana, call))).toEqual(new Set([429]))
  expect(await flood(() => tokens(ana, made, '0x'))).toContain(429)
}, 60_000)

test('a transaction lands and its record is kept when the answer of Tempo is lost', async () => {
  // Tempo's node sometimes takes a transaction and then answers with an error page.
  const page = '<!DOCTYPE html><html>502 Bad Gateway</html>'
  let submit = chain.submit
  const { call } = server({ submit: (...args) => submit(...args), retryMs: 0 })
  const [ana, bruno] = ['Ana', 'Bruno'].map(person) as [Person, Person]
  const { id, creatorToken } = await open(ana, { name: 'Lost answers', demo: true }, call)
  await prove(ana, call)
  let pot = await call(`/pots/${id}/seal`, { threshold: 1, creatorToken })
  const pay = (amount: string) =>
    call(`/pots/${id}/proposals`, { kind: 'pay', ...as(ana, id), to: bruno.address, amount })
  const landed = async () => {
    const paid = pot.proposals[0]!
    expect(paid).toMatchObject({ status: 'sent', error: null })
    expect(await call<Receipt>(`/proposals/${paid.id}/receipt`)).toMatchObject({
      hash: paid.txHash,
      ok: true,
    })
  }

  const send = chain.client.sendRawTransactionSync
  try {
    // When the node takes nothing, the caller gets no part of its error page.
    chain.client.sendRawTransactionSync = (async () => {
      throw Object.assign(new Error('HTTP request failed.'), { details: page })
    }) as typeof send
    await expect(call(`/pots/${id}/fund`, {})).rejects.toThrow(
      /^Something went wrong on the server\.$/,
    )

    // Now the node takes each transaction, and each answer is lost on the way back.
    chain.client.sendRawTransactionSync = (async (sent) => {
      await send(sent)
      throw new Error(page)
    }) as typeof send
    // The test money arrived, so the fund is not an error.
    pot = await call(`/pots/${id}/fund`, {})
    expect(BigInt(pot.balance!)).toBeGreaterThan(0n)
    // The payment landed, so it is sent and it has its receipt.
    pot = await approve(await pay('1'), ana, call)
    await landed()
  } finally {
    chain.client.sendRawTransactionSync = send
  }

  // The same loss one level up: the first try lands and fails, and the next try is told
  // that the nonce is used. The hash of the first try finds what Tempo recorded.
  let lost: string | undefined
  submit = async (...args) => {
    if (lost) throw Object.assign(new Error('nonce too low'), { hash: lost })
    lost = (await chain.submit(...args)).hash
    throw Object.assign(new Error(page), { hash: lost })
  }
  pot = await approve(await pay('2'), ana, call)
  expect(pot.proposals[0]).toMatchObject({
    status: 'open',
    error: 'Tempo did not answer. Trying again.',
  })
  // Each look at the pot starts another try.
  for (let i = 0; i < 100 && pot.proposals[0]!.status === 'open'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    pot = await call(`/pots/${id}`)
  }
  expect(pot.proposals[0]!.txHash).toBe(lost!)
  await landed()
  const paid = await client.token.getBalance({ account: bruno.address, token })
  expect(paid.amount).toBe(3_000_000n)
}, 120_000)

test('a preview keeps the dollar patterns of a memo or a name', () => {
  const page = '<head><title>pot</title><meta name="description" content="shared money" /></head>'
  const html = withCard(
    page,
    { title: "Pay $' to Ana", text: 'for $& and $`' },
    'https://pot.test/p/x',
  )
  expect(html).toContain("<title>Pay $' to Ana · pot</title>")
  expect(html).toContain('<meta name="description" content="for $&amp; and $`" />')
})
