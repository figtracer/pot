// Runs the pot server on Bun, with SQLite in a local file. This is the
// entry for development, tests and any host that runs one long process.

import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { Hono } from 'hono'
import { serveStatic } from 'hono/bun'
import { isNetwork } from '../shared/network'
import { createApi, type Db, schema } from './app'
import { claude } from './brain'
import { type Card, withCard } from './card'
import { telegram } from './telegram'

const sqlite = new Database(process.env.POT_DB ?? 'pot.sqlite', { create: true })
sqlite.exec('PRAGMA journal_mode = WAL;')
sqlite.exec(schema)

const bind = (params: unknown[]) => params as never[]
const db: Db = {
  all: (sql, ...params) => sqlite.query(sql).all(...bind(params)) as never,
  get: (sql, ...params) => sqlite.query(sql).get(...bind(params)) as never,
  run: (sql, ...params) => void sqlite.query(sql).run(...bind(params)),
}

const app = new Hono()
// The bot runs when its token and its secret are in the environment.
const { TELEGRAM_TOKEN, TELEGRAM_SECRET, ANTHROPIC_API_KEY, POT_ORIGIN, POT_NETWORK } = process.env
const bot =
  TELEGRAM_TOKEN && TELEGRAM_SECRET
    ? {
        origin: POT_ORIGIN ?? 'http://localhost:5173',
        secret: TELEGRAM_SECRET,
        telegram: telegram(TELEGRAM_TOKEN),
        brain: ANTHROPIC_API_KEY ? claude(ANTHROPIC_API_KEY, process.env.POT_MODEL) : undefined,
      }
    : undefined

// The network of a new pot: `testnet` or `mainnet`. Default testnet.
const network = isNetwork(POT_NETWORK) ? POT_NETWORK : undefined

// The paid demo for agents runs when its secret is in the environment.
app.route('/api', createApi(db, { bot, network, mppSecret: process.env.MPP_SECRET_KEY }))

// The same process serves the built web client when it exists.
if (existsSync('web/dist')) {
  // A pot's page carries its preview, so a pasted link shows what it is about.
  app.get('/p/:id', async (c) => {
    const html = await Bun.file('web/dist/index.html').text()
    const { search } = new URL(c.req.url)
    const card = await Promise.resolve(
      app.request(`/api/pots/${c.req.param('id')}/card${search}`),
    ).then((response) => (response.ok ? (response.json() as Promise<Card>) : null))
    return c.html(card ? withCard(html, card, c.req.url) : html)
  })
  app.use('/*', serveStatic({ root: 'web/dist' }))
  app.get('*', serveStatic({ path: 'web/dist/index.html' }))
}

const port = Number(process.env.PORT ?? 8787)
console.log(`pot server on http://localhost:${port}`)

export default { port, fetch: app.fetch, idleTimeout: 60 }
