// Drives the bot through a chat's whole story on Tempo testnet, with a
// recorded Telegram in place of the real one and a scripted model.
//
// It needs the network and the testnet faucet: `bun test`.

import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Account, createClient, P256 } from 'viem/tempo'
import { createApi, type Db, schema } from '../server/app'
import * as chain from '../server/chain'
import { cardOf, SHOP, withCard } from '../server/card'
import type { Brain } from '../server/brain'
import type { Button, Telegram } from '../server/telegram'
import type { Pot } from '../shared/types'
import { decode } from '../shared/wire'

const token = '0x20c0000000000000000000006a37DA5C996874BE'
const client = createClient({ feeToken: token, testnet: true })
const secret = 'test-secret'
const chat = -1001

// Everything the bot posts lands here, in order.
type Post = { id: number; html: string; buttons: Button[]; edits: number }
const posts: Post[] = []
const recorded: Telegram = {
  async send(_chatId, html, buttons = []) {
    posts.push({ id: posts.length + 1, html, buttons, edits: 0 })
    return posts.length
  },
  async edit(_chatId, messageId, html, buttons = []) {
    const post = posts[messageId - 1]!
    Object.assign(post, { html, buttons, edits: post.edits + 1 })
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
const say = (text: string, from = 'Ana') =>
  call(
    '/telegram/hook',
    {
      message: {
        message_id: 1,
        text,
        chat: { id: chat, type: 'supergroup', title: 'Lisbon crew' },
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
  pot = await call(`/pots/${id}/fund`, {})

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
  for (let i = 0; i < 40 && pot.proposals[0]!.status === 'open'; i++) {
    await new Promise((done) => setTimeout(done, 250))
    pot = await call(`/pots/${id}`)
  }
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(posted.html).toContain('Paid. Approved by Ana, Bruno.')
  expect(posted.buttons[0]!.text).toBe('Receipt')
  expect(posted.edits).toBe(3)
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
}, 120_000)
