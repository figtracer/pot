// Calls to the pot server, and the list of pots this browser has opened.

import type { Pot } from '../../shared/types'

export async function api<T = Pot>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = (await response.json().catch(() => ({ error: 'The server did not answer.' }))) as {
    error?: string
    code?: string
  }
  if (!response.ok)
    throw Object.assign(new Error(json.error ?? 'The request failed.'), {
      status: response.status,
      // The server names a refusal that the caller can act on.
      code: json.code,
    })
  return json as T
}

export type Known = { id: string; name: string; color?: string; creatorToken?: string }

const store = 'pot:pots'

export function known(): Known[] {
  try {
    return JSON.parse(localStorage.getItem(store) ?? '[]')
  } catch {
    return []
  }
}

export function remember(pot: Known) {
  const before = known()
  const old = before.find((p) => p.id === pot.id)
  const next = [{ ...old, ...pot }, ...before.filter((p) => p.id !== pot.id)]
  localStorage.setItem(store, JSON.stringify(next.slice(0, 30)))
}

/** Takes a pot off this browser's list. */
export function forget(id: string) {
  localStorage.setItem(store, JSON.stringify(known().filter((p) => p.id !== id)))
}

/** Base units as a number of dollars. */
export const dollars = (base: string) => Number(BigInt(base)) / 1e6

export const usd = (base: string | null | undefined) => {
  if (base == null) return '—'
  const value = dollars(base)
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`

export const explorer = 'https://explore.testnet.tempo.xyz'
