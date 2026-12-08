// The paid demo: one route that asks ten cents for a fortune over the Machine
// Payments Protocol, so an agent's whole loop can be shown on testnet. An
// agent pays it from its pot with the key the members gave it.
//
// mppx keeps a record of each payment, so that one payment cannot buy two
// fortunes. The record lives in the pot's own SQLite store, which every
// request of a Durable Object shares and a restart keeps.

import { Mppx, type Store, tempo } from 'mppx/server'
import { Json } from 'ox'
import { currencies } from '../shared/money'
import type { Address } from '../shared/types'
import type { Db } from './app'

/** What a fortune costs, in OUSD. */
export const PRICE = '0.10'

const fortunes = [
  'A small budget, well kept, goes further than a large one.',
  'Ask for what you need, and say why. The group says yes more often than you think.',
  'The limit is not a wall. It is the place where you ask.',
  'Money that waits for two signatures waits for good reasons.',
  'Today you will spend less than you planned, and nobody will mind.',
  'A friend who approves on the first knock is a friend indeed.',
  'Every pot mends. The fine lines are the history of what it paid for.',
  'Three cents of fee, ten cents of wisdom, and a whole day ahead.',
]

/**
 * A store for mppx in the pot's SQLite tables. Each call to the database is synchronous, so a
 * read and the write that follows it run with nothing in between: an update is atomic.
 */
function sqliteStore(db: Db): Store.AtomicStore {
  const read = (key: string) => {
    const row = db.get<{ value: string; expires: number | null }>(
      'SELECT value, expires FROM mpp_store WHERE key = ?',
      key,
    )
    if (!row) return null
    if (row.expires !== null && row.expires <= Date.now()) {
      db.run('DELETE FROM mpp_store WHERE key = ?', key)
      return null
    }
    return Json.parse(row.value)
  }
  const write = (key: string, value: unknown, expires: number | null) => {
    // Records that ran out go at each write, so the table holds only the live ones.
    db.run('DELETE FROM mpp_store WHERE expires IS NOT NULL AND expires <= ?', Date.now())
    db.run(
      'INSERT OR REPLACE INTO mpp_store (key, value, expires) VALUES (?, ?, ?)',
      key,
      Json.stringify(value),
      expires,
    )
  }
  // A record of a payment says when it runs out. The row runs out with it.
  const ownExpiry = (value: unknown) =>
    typeof value === 'object' && value !== null && typeof (value as any).expires === 'number'
      ? ((value as any).expires as number)
      : null
  return {
    async get(key) {
      return read(key) as never
    },
    async put(key, value, options) {
      write(key, value, options?.ttlMs ? Date.now() + options.ttlMs : ownExpiry(value))
    },
    async delete(key) {
      db.run('DELETE FROM mpp_store WHERE key = ?', key)
    },
    async update(key, fn) {
      const change = fn(read(key) as never)
      if (change.op === 'set') write(key, change.value, ownExpiry(change.value))
      if (change.op === 'delete') db.run('DELETE FROM mpp_store WHERE key = ?', key)
      return change.result
    },
  }
}

/**
 * The fortune route. It answers 402 with a challenge until the request carries a payment of
 * `PRICE` OUSD to `recipient`, and then a fortune with the receipt.
 */
export function fortuneTeller(db: Db, secretKey: string, recipient: Address) {
  const mppx = Mppx.create({
    methods: [
      tempo.charge({
        recipient,
        testnet: true,
        currencies: [currencies[0]!.token],
        store: sqliteStore(db),
      }),
    ],
    secretKey,
  })
  return async (request: Request) => {
    const result = await mppx.charge({ amount: PRICE, description: 'A fortune' })(request)
    if (result.status === 402) return result.challenge
    const fortune = fortunes[Math.floor(Math.random() * fortunes.length)]
    return result.withReceipt(Response.json({ fortune }))
  }
}
