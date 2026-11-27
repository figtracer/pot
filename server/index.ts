// Runs the pot server on Bun, with SQLite in a local file. This is the
// entry for development, tests and any host that runs one long process.

import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { Hono } from 'hono'
import { serveStatic } from 'hono/bun'
import { createApi, type Db, schema } from './app'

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
app.route('/api', createApi(db))

// The same process serves the built web client when it exists.
if (existsSync('web/dist')) {
  app.use('/*', serveStatic({ root: 'web/dist' }))
  app.get('*', serveStatic({ path: 'web/dist/index.html' }))
}

const port = Number(process.env.PORT ?? 8787)
console.log(`pot server on http://localhost:${port}`)

export default { port, fetch: app.fetch, idleTimeout: 60 }
