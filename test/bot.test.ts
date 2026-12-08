// Drives the bot through a chat's whole story on Tempo testnet, with a
// recorded Telegram in place of the real one and a scripted model.
//
// It needs the network and the testnet faucet: `bun test`.

import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Account, createClient, P256 } from 'viem/tempo'
import { createApi, type Db, schema } from '../server/app'
import { parse } from '../server/bot'
import * as chain from '../server/chain'
import { cardOf, SHOP, withCard } from '../server/card'
import type { Brain } from '../server/brain'
import type { Button, Telegram } from '../server/telegram'
import { signInHash } from '../shared/signin'
import type { Pot } from '../shared/types'
import { decode } from '../shared/wire'

const token = '0x20c0000000000000000000006a37DA5C996874BE'
const client = createClient({ feeToken: token, testnet: true })
const secret = 'test-secret'
const chat = -1001

// Everything the bot posts lands here, in order. A message keeps each text it showed.
type Post = { id: number; html: string; buttons: Button[]; shown: string[] }
const posts: Post[] = []
const recorded: Telegram = {
  async send(_chatId, html, buttons = []) {
    posts.push({ id: posts.length + 1, html, buttons, shown: [html] })
    return posts.length
  },
  async edit(_chatId, messageId, html, buttons = []) {
    const post = posts[messageId - 1]!
    // The bot edits again each time a submission is tried again. An edit that
    // changes nothing shows nothing new.
    if (html !== post.html) post.shown.push(html)
    Object.assign(post, { html, buttons })
  },
  async setup() {
    return 'potbot'
  },
}

// The model is scripted: it reads the pot, then does what the test queued.
const script: { name: string; input: Record<string, unknown> }[] = []
const heard: string[] = []
const brain: Brain = async ({ text, run }) => {
  heard.push(text)
  await run('pot_status', {})
  for (const step of script.splice(0)) await run(step.name, step.input)
  return 'It is up for approval.'
}

const sqlite = new Database(':memory:')
sqlite.exec(schema)
const bind = (params: unknown[]) => params as never[]
const db: Db = {
  all: (sql, ...params) => sqlite.query(sql).all(...bind(params)) as never,
  get: (sql, ...params) => sqlite.query(sql).get(...bind(params)) as never,
  run: (sql, ...params) => void sqlite.query(sql).run(...bind(params)),
}
// The first submission meets a node that answers with an error page, as the
// testnet node sometimes does.
let outages = 1
const submit: typeof chain.submit = (...args) => {
  if (outages-- > 0) throw new Error('<!DOCTYPE html><html>502 Bad Gateway</html>')
  return chain.submit(...args)
}

const app = new Hono().route(
  '/api',
  createApi(db, {
    bot: { origin: 'https://pot.test', secret, telegram: recorded, brain },
    submit,
    retryMs: 100,
    // Mainnet takes pots here, and no node is asked.
    live: async () => true,
  }),
)

async function call<T = Pot>(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await app.fetch(
    new Request(`http://pot.test/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }),
  )
  const json = (await response.json()) as { error?: string }
  if (!response.ok) throw new Error(json.error)
  return json as T
}

/** Delivers one chat message to the bot, as Telegram would. */
const say = (text: string, from = 'Ana', room = { id: chat, title: 'Lisbon crew' }) =>
  call(
    '/telegram/hook',
    {
      message: {
        message_id: 1,
        text,
        chat: { ...room, type: 'supergroup' },
        from: { first_name: from },
      },
    },
    { 'x-telegram-bot-api-secret-token': secret },
  )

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

async function approve(pot: Pot, who: ReturnType<typeof person>) {
  const proposal = pot.proposals.find((p) => p.status === 'open')!
  const signature = await client.signTransaction({ ...decode(proposal.wire!), account: who.key })
  return call(`/proposals/${proposal.id}/approvals`, { address: who.address, signature })
}

const last = () => posts[posts.length - 1]!

/** Waits for something the server does in its own time, such as a retry or a post in the chat. */
async function until<T>(what: string, read: () => T | Promise<T>, ms = 30_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`)
    await new Promise((done) => setTimeout(done, 100))
  }
}

/**
 * Puts test money in the pot. The testnet node sometimes answers a transfer
 * with an error page though the transfer landed. The test needs the money,
 * not the answer, so after an error it reads the pot until the money shows.
 */
async function fund(id: string) {
  try {
    return await call(`/pots/${id}/fund`, {})
  } catch (error) {
    const said = String(error).slice(0, 80)
    return until(
      `test money to reach the pot after "${said}"`,
      async () => {
        const pot = await call(`/pots/${id}`)
        return pot.balances.length ? pot : null
      },
      10_000,
    )
  }
}

/**
 * Waits until the pot's newest request is paid and its message in the chat
 * says so. The node can lose its answer to a real submission too, so the
 * request can stay open for a few tries. Each read of the pot makes the server
 * try again, and the bot edits its message a moment after the request changes.
 */
async function settled(id: string, post: Post) {
  const pot = await until('Tempo to take the payment', async () => {
    const pot = await call(`/pots/${id}`)
    return pot.proposals[0]!.status === 'open' ? null : pot
  })
  expect(pot.proposals[0]).toMatchObject({ status: 'sent', error: null })
  await until('the chat to show the payment', () => post.html.includes('Paid.'))
  return pot
}

test('a chat sets up a pot, asks the bot to pay, and approves', async () => {
  const [ana, bruno] = ['Ana', 'Bruno'].map(person) as [
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]

  // Only Telegram, which knows the secret, can reach the bot.
  await expect(call('/telegram/hook', { message: {} }, {})).rejects.toThrow()
  const setup = await call<{ username: string }>('/telegram/setup', {}, { 'x-pot-secret': secret })
  expect(setup.username).toBe('potbot')

  // A chat with no pot gets a link to set one up.
  await say('/pot')
  const invite = new URL(last().buttons[0]!.url).searchParams.get('chat')!
  expect(invite).toBeTruthy()
  expect((await call<{ title: string }>(`/chats/${invite}`)).title).toBe('Lisbon crew')

  // The pot opened from that link lives in the chat, and the chat hears what happens to it.
  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Lisbon trip',
    chat: invite,
    // The test pays from the pot, and only a demo pot takes test money.
    demo: true,
    member: ana.member,
  })
  expect(last().html).toContain('Lisbon trip')
  await call(`/pots/${id}/members`, bruno.member)
  expect(last().html).toBe('Bruno joined the pot.')
  let pot = await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  expect(pot.chat).toBe('Lisbon crew')
  expect(last().html).toContain('The pot is open')
  pot = await fund(id)

  // Talk that is not for the bot is not read.
  await say('where are we eating tonight?')
  expect(heard).toHaveLength(0)

  // A common request is read with no model, and becomes a request the members approve.
  await say('@potbot pay Bruno back 20 for dinner')
  expect(heard).toHaveLength(0)
  pot = await call(`/pots/${id}`)
  const request = pot.proposals[0]!
  expect(request.detail).toMatchObject({ to: bruno.address, amount: '20', asker: 'Ana' })
  // The bot is not a member: the request carries the pot's own address.
  expect(request.by).toBe(pot.address!)

  const posted = posts.find((p) => p.html.includes('to Bruno'))!
  expect(posted.html).toContain('<b>Pay $20.00 OUSD to Bruno</b>')
  expect(posted.html).toContain('□□ 0 of 2 approved')
  expect(posted.buttons[0]!.url).toBe(`https://pot.test/p/${id}?request=${request.id}`)
  // A link to the request previews it in any chat app, WhatsApp included.
  const card = await call<{ title: string; text: string }>(`/pots/${id}/card?request=${request.id}`)
  expect(card).toEqual(cardOf(pot, request.id))
  expect(card.title).toBe('Pay $20.00 OUSD to Bruno')
  expect(card.text).toBe('dinner · Lisbon trip · 0 of 2 approved. Tap to approve.')
  const page = withCard(
    '<title>pot</title><meta name="description" content="x" />',
    { title: 'Pay "A&B" <now>', text: card.text },
    `https://pot.test/p/${id}?request=${request.id}`,
  )
  expect(page).toContain(
    '<meta property="og:title" content="Pay &quot;A&amp;B&quot; &lt;now&gt;" />',
  )
  expect(page).toContain('<meta property="og:image" content="https://pot.test/card.jpg" />')
  expect((await call<{ title: string }>(`/pots/${id}/card`)).title).toBe('Lisbon trip')

  // The request itself is the answer: the bot adds no chatter after it.
  expect(last()).toBe(posted)

  // Each approval updates the same message, and the last one pays.
  pot = await approve(pot, ana)
  expect(posted.html).toContain('■□ 1 of 2 approved: Ana')
  // Tempo does not answer the first submission. The request stays open and is tried again.
  pot = await approve(pot, bruno)
  expect(pot.proposals[0]).toMatchObject({
    status: 'open',
    error: 'Tempo did not answer. Trying again.',
  })
  pot = await settled(id, posted)
  expect(posted.html).toContain('Paid. Approved by Ana, Bruno.')
  // The message links the receipt, also when the real node loses its answer.
  const { txHash } = pot.proposals[0]!
  expect(posted.buttons).toEqual([
    { text: 'Receipt', url: `https://explore.testnet.tempo.xyz/tx/${txHash}` },
  ])
  expect(txHash).toMatch(/^0x/)
  // The one message showed each step once, however many times Tempo was tried.
  expect(last()).toBe(posted)
  expect(posted.shown.map((html) => html.split('\n').at(-1))).toEqual([
    '□□ 0 of 2 approved',
    '■□ 1 of 2 approved: Ana',
    '■■ 2 of 2 approved: Ana, Bruno',
    'Paid. Approved by Ana, Bruno.',
  ])
  const paid = await client.token.getBalance({ account: bruno.address, token })
  expect(paid.amount).toBe(20_000_000n)

  // A looser sentence goes to the model, which makes the request with a tool.
  // A purchase pays the stand-in shop, and the chat is told nothing real was bought.
  script.push({ name: 'request_purchase', input: { what: '$50 gift card for Ana', amount: '50' } })
  await say('/ask it is Ana’s birthday on Friday, fifty on a gift card should do', 'Bruno')
  expect(heard[0]).toContain('Bruno says to you: it is Ana’s birthday')
  expect(last().html).toBe('It is up for approval.')
  pot = await call(`/pots/${id}`)
  expect(pot.proposals[0]!.detail).toMatchObject({ to: SHOP, asker: 'Bruno' })
  pot = await approve(pot, bruno)
  pot = await approve(pot, ana)
  const bought = posts.find((p) => p.html.includes('the shop'))!
  pot = await settled(id, bought)
  expect(bought.html).toContain('nothing real was bought')

  // A name the pot does not know is said back to the chat, and nothing is requested.
  await say('/pay Zed 5')
  expect(last().html).toContain('Nobody in the pot is called "Zed"')
  expect((await call(`/pots/${id}`)).proposals).toHaveLength(2)

  // With no model at all, the bot still takes the common requests and says what it can read.
  const free = new Hono().route(
    '/api',
    createApi(db, { bot: { origin: 'https://pot.test', secret, telegram: recorded } }),
  )
  const tell = (text: string) =>
    free.fetch(
      new Request('http://pot.test/api/telegram/hook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
        body: JSON.stringify({
          message: {
            message_id: 1,
            text,
            chat: { id: chat, type: 'supergroup', title: 'Lisbon crew' },
            from: { first_name: 'Ana' },
          },
        }),
      }),
    )
  await tell('@potbot where should we go in December?')
  expect(last().html).toContain('/pay Bruno 20 for dinner')
  await tell('/buy 30 pizza')
  expect((await call(`/pots/${id}`)).proposals[0]!.detail).toMatchObject({
    to: SHOP,
    memo: 'pizza',
  })
  expect(heard).toHaveLength(1)

  // The bot asked with no token: it is not a member, and it does not ask over the web. A
  // member who moves the pot to another chat needs a token. Ana's address alone, which the
  // pot shows to anyone, moves nothing.
  await say('/pot', 'Mallory', { id: -1002, title: 'Other chat' })
  const link = new URL(last().buttons[0]!.url).searchParams.get('chat')!
  await expect(call(`/pots/${id}/chat`, { chat: link, by: ana.address })).rejects.toThrow(
    'Prove that this is you, then try again.',
  )
  expect((await call(`/pots/${id}`)).chat).toBe('Lisbon crew')
  // Ana's key signs in for her token, and with it she moves the pot.
  const { challenge } = await call<{ challenge: string }>('/challenge', { address: ana.address })
  const { tokens } = await call<{ tokens: Record<string, string> }>('/tokens', {
    address: ana.address,
    challenge,
    signature: await ana.key.sign({ hash: signInHash(challenge) }),
  })
  pot = await call(`/pots/${id}/chat`, { chat: link, by: ana.address, memberToken: tokens[id] })
  expect(pot.chat).toBe('Other chat')

  // The bot keeps the last lines that each chat said to it. When the pot is deleted, the
  // lines of its chat go with it, and the lines of the chat it left stay.
  await say('/ask is a boat a good idea', 'Mallory', { id: -1002, title: 'Other chat' })
  const logged = () =>
    (db.all('SELECT DISTINCT chat_id FROM chat_log ORDER BY chat_id') as { chat_id: string }[]).map(
      (line) => line.chat_id,
    )
  expect(logged()).toEqual(['-1001', '-1002'])
  await call(`/pots/${id}/delete`, { creatorToken })
  expect(last().html).toBe('“Lisbon trip” was deleted.')
  expect(logged()).toEqual(['-1001'])
  expect(db.all('SELECT chat_id FROM chats')).toEqual([])
}, 120_000)

test('the bot buys nothing for a pot that holds real money', async () => {
  const ana = person('Ana')
  const room = { id: -1003, title: 'Flat' }
  await say('/pot', 'Ana', room)
  const invite = new URL(last().buttons[0]!.url).searchParams.get('chat')!
  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Rent',
    chat: invite,
    network: 'mainnet',
    member: ana.member,
  })
  await call(`/pots/${id}/seal`, { threshold: 1, creatorToken })

  // The shop is a stand-in address, so a purchase there would lose real money.
  await say('/buy 30 pizza', 'Ana', room)
  expect(last().html).toBe('I cannot buy things with real money yet. Ask me to pay a person.')
  // A dollar that only testnet has is not one of this pot's.
  await say('/pay Ana 5 alphaUSD', 'Ana', room)
  expect(last().html).toBe('The pot holds OUSD, USDC.e.')
  expect((await call(`/pots/${id}`)).proposals).toEqual([])
}, 60_000)

test('the bot reads a currency whose symbol has a dot', () => {
  expect(parse('pay Bruno 20 USDC.e for dinner')).toEqual({
    name: 'request_payment',
    input: { to: 'Bruno', amount: '20', currency: 'USDC.e', reason: 'dinner' },
  })
  // The dot stands for itself: other text there is the reason, not the currency.
  expect(parse('pay Bruno 20 USDCxe')).toEqual({
    name: 'request_payment',
    input: { to: 'Bruno', amount: '20', reason: 'USDCxe' },
  })
})
