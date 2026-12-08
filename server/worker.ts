// Runs the pot server on Cloudflare Workers. One Durable Object holds the
// SQLite store and answers every API call, so the store has a single writer.
// The Worker in front of it serves the built web client.

import { DurableObject } from 'cloudflare:workers'
import { Hono } from 'hono'
import { isNetwork } from '../shared/network'
import { createApi, type Db, schema } from './app'
import { claude } from './brain'
import { type Card, withCard } from './card'
import { telegram } from './telegram'

type Env = {
  STORE: DurableObjectNamespace<PotStore>
  ASSETS: Fetcher
  // The bot runs when its token and its secret are set as secrets.
  TELEGRAM_TOKEN?: string
  TELEGRAM_SECRET?: string
  ANTHROPIC_API_KEY?: string
  // Which Claude model reads requests, when a key is set.
  POT_MODEL?: string
  POT_ORIGIN?: string
  // The network of a new pot: `testnet` or `mainnet`. Default testnet.
  POT_NETWORK?: string
  // Binds the paid demo's challenges. Without it the demo is off.
  MPP_SECRET_KEY?: string
}

export class PotStore extends DurableObject<Env> {
  private app: Hono

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const { sql } = ctx.storage
    sql.exec(schema)
    const bind = (params: unknown[]) => params as never[]
    const db: Db = {
      all: (query, ...params) => sql.exec(query, ...bind(params)).toArray() as never,
      get: (query, ...params) => (sql.exec(query, ...bind(params)).toArray()[0] ?? null) as never,
      run: (query, ...params) => void sql.exec(query, ...bind(params)),
    }
    const bot =
      env.TELEGRAM_TOKEN && env.TELEGRAM_SECRET
        ? {
            origin: env.POT_ORIGIN ?? 'https://pot.figtracer.com',
            secret: env.TELEGRAM_SECRET,
            telegram: telegram(env.TELEGRAM_TOKEN),
            brain: env.ANTHROPIC_API_KEY ? claude(env.ANTHROPIC_API_KEY, env.POT_MODEL) : undefined,
          }
        : undefined
    const network = isNetwork(env.POT_NETWORK) ? env.POT_NETWORK : undefined
    this.app = new Hono().route(
      '/api',
      createApi(db, { bot, network, mppSecret: env.MPP_SECRET_KEY }),
    )
  }

  override fetch(request: Request) {
    return this.app.fetch(request) as Promise<Response>
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    const store = env.STORE.get(env.STORE.idFromName('pots'))
    if (url.pathname.startsWith('/api/')) return store.fetch(request)

    // A pot's page carries its preview, so a pasted link shows what it is about.
    const pot = url.pathname.match(/^\/p\/([a-z0-9]+)$/)?.[1]
    if (!pot || request.method !== 'GET') return env.ASSETS.fetch(request)
    const page = await env.ASSETS.fetch(request)
    const card = await store
      .fetch(new Request(`${url.origin}/api/pots/${pot}/card${url.search}`))
      .then((response) => (response.ok ? (response.json() as Promise<Card>) : null))
      .catch(() => null)
    if (!card) return page
    return new Response(withCard(await page.text(), card, request.url), {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
    })
  },
}
