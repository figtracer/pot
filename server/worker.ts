// Runs the pot server on Cloudflare Workers. One Durable Object holds the
// SQLite store and answers every API call, so the store has a single writer.
// The Worker in front of it serves the built web client.

import { DurableObject } from 'cloudflare:workers'
import { Hono } from 'hono'
import { createApi, type Db, schema } from './app'

type Env = {
  STORE: DurableObjectNamespace<PotStore>
  ASSETS: Fetcher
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
    this.app = new Hono().route('/api', createApi(db))
  }

  override fetch(request: Request) {
    return this.app.fetch(request) as Promise<Response>
  }
}

export default {
  fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname.startsWith('/api/'))
      return env.STORE.get(env.STORE.idFromName('pots')).fetch(request)
    return env.ASSETS.fetch(request)
  },
}
