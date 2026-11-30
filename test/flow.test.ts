// Drives the server through a pot's whole life on Tempo testnet, with
// headless passkey-type keys in place of members' devices.
//
// It needs the network and the testnet faucet: `bun test`.

import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Account, createClient, P256 } from 'viem/tempo'
import { createApi, type Db, schema } from '../server/app'
import { withCard } from '../server/card'
import * as chain from '../server/chain'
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
    const json = (await response.json()) as { error?: string }
    if (!response.ok) throw new Error(json.error)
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
  return { key, member, address: key.address }
}

const sign = (proposal: Proposal, who: ReturnType<typeof person>) =>
  client.signTransaction({ ...decode(proposal.wire!), account: who.key })

async function approve(pot: Pot, who: ReturnType<typeof person>, via = call) {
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
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]

  // Only a demo pot takes test money.
  const real = await call<{ id: string }>('/pots', { name: 'Real pot', member: ana.member })
  await expect(call(`/pots/${real.id}/fund`, {})).rejects.toThrow('Only a demo pot')

  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Lisbon trip',
    demo: true,
    member: ana.member,
  })
  await call(`/pots/${id}/members`, bruno.member)
  let pot = await call(`/pots/${id}/members`, carla.member)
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
    by: ana.address,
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

    by: bruno.address,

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

  pot = await call(`/pots/${id}/color`, { by: carla.address, color: 'sky' })

  expect(pot.color).toBe('sky')

  await expect(call(`/pots/${id}/color`, { by: dana.address, color: 'rose' })).rejects.toThrow()

  // Dana asks to join, and the members approve the update.
  pot = await call(`/pots/${id}/members`, dana.member)
  expect(pot.members.find((m) => m.name === 'Dana')!.status).toBe('pending')
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'add',
    by: bruno.address,
    member: dana.address,
  })
  pot = await approve(pot, bruno)
  pot = await approve(pot, carla)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.members.filter((m) => m.status === 'active')).toHaveLength(4)

  // The new member can approve at the new version, and the address is the same.
  const address = pot.address
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'remove',
    by: dana.address,
    member: ana.address,
  })
  pot = await approve(pot, dana)
  pot = await approve(pot, bruno)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.members.map((m) => m.name)).toEqual(['Bruno', 'Carla', 'Dana'])
  expect(pot.address).toBe(address)

  // A removed member's approval no longer counts.
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',
    by: dana.address,
    to: ana.address,
    amount: '1',
  })
  await expect(approve(pot, ana)).rejects.toThrow('Only members can approve.')

  // A removed member who asks again is one row, whatever the case of the address they send.
  pot = await call(`/pots/${id}/members`, { ...ana.member, address: ana.address.toLowerCase() })
  expect(pot.members.filter((m) => m.name === 'Ana')).toEqual([
    { address: ana.address, name: 'Ana', weight: 1, status: 'pending', kind: 'local' },
  ])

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
  const [ana, bruno, carla] = ['Ana', 'Bruno', 'Carla'].map(person) as [
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]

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
  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Rent',
    member: { ...ana.member, address: ana.address.toLowerCase() },
  })
  await call(`/pots/${id}/members`, bruno.member)
  let pot = await call(`/pots/${id}/members`, carla.member)
  expect(pot.members.map((m) => m.address)).toEqual([ana.address, bruno.address, carla.address])

  // A missing or odd `by` is nobody. A glaze is one of the listed names only.
  for (const by of [undefined, 'garbage', 5, [ana.address]])
    await expect(call(`/pots/${id}/color`, { color: 'sky', by })).rejects.toThrow(
      'Only members can repaint the pot.',
    )
  for (const color of ['__proto__', 'constructor', 'toString'])
    await expect(call(`/pots/${id}/color`, { color, by: ana.address })).rejects.toThrow(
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
      by: ana.address,
      to: bruno.address,
      amount: '1',
      ...extra,
    })
  await expect(pay({ amount: 1.5 })).rejects.toThrow('Send the amount as text')
  await expect(pay({ to: [bruno.address] })).rejects.toThrow('The recipient address is not valid.')
  await expect(pay({ token: 7 })).rejects.toThrow('The currency address is not valid.')
  await expect(pay({ token: 'abc' })).rejects.toThrow('The pot does not hold that currency.')
  await expect(call(`/pots/${id}/proposals`, { kind: 'remove', by: ana.address })).rejects.toThrow(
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
  const [ana, bruno] = ['Ana', 'Bruno'].map(person) as [
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]
  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Rent',
    member: ana.member,
  })
  await call(`/pots/${id}/members`, bruno.member)
  let pot = await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  const waiting = () => pot.members.filter((m) => m.status === 'pending').map((m) => m.name)

  // A store from before addresses had one form can hold a removed member in lower case.
  // When that person asks again, the old row goes.
  db.run(
    "UPDATE members SET status = 'removed', address = lower(address) WHERE pot_id = ? AND name = 'Bruno'",
    id,
  )
  pot = await call(`/pots/${id}/members`, bruno.member)
  expect(db.all("SELECT address, status FROM members WHERE name = 'Bruno'")).toEqual([
    { address: bruno.address, status: 'pending' },
  ])

  // Eight people can wait. The ninth is refused until a member turns one down.
  const guests = Array.from({ length: 8 }, (_, i) => person(`Guest ${i}`))
  for (const guest of guests.slice(0, 7)) pot = await call(`/pots/${id}/members`, guest.member)
  expect(waiting()).toHaveLength(8)
  await expect(call(`/pots/${id}/members`, guests[7]!.member)).rejects.toThrow(
    'Too many people are waiting to join.',
  )
  const reject = (member: string, by: string) => call(`/pots/${id}/members/reject`, { member, by })
  await expect(reject(guests[0]!.address, guests[1]!.address)).rejects.toThrow(
    'Only members can turn down a request to join.',
  )
  await expect(reject(ana.address, ana.address)).rejects.toThrow(
    'Nobody with this key asked to join.',
  )
  pot = await reject(guests[0]!.address.toLowerCase(), ana.address)
  expect(waiting()).not.toContain('Guest 0')
  pot = await call(`/pots/${id}/members`, guests[7]!.member)
  expect(waiting()).toHaveLength(8)

  // One caller can ask 20 times in ten minutes, and the refusal says how long the wait is.
  for (let asked = 9; asked < 20; asked++) {
    await reject(guests[7]!.address, ana.address)
    await call(`/pots/${id}/members`, guests[7]!.member)
  }
  await reject(guests[7]!.address, ana.address)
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

test('a transaction lands and its record is kept when the answer of Tempo is lost', async () => {
  // Tempo's node sometimes takes a transaction and then answers with an error page.
  const page = '<!DOCTYPE html><html>502 Bad Gateway</html>'
  let submit = chain.submit
  const { call } = server({ submit: (...args) => submit(...args), retryMs: 0 })
  const [ana, bruno] = ['Ana', 'Bruno'].map(person) as [
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]
  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Lost answers',
    demo: true,
    member: ana.member,
  })
  let pot = await call(`/pots/${id}/seal`, { threshold: 1, creatorToken })
  const pay = (amount: string) =>
    call(`/pots/${id}/proposals`, { kind: 'pay', by: ana.address, to: bruno.address, amount })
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
