// The currencies a pot can hold and the glazes a pot can wear. Both sides
// use this list, so a pot looks the same to every member.

import type { Address } from './types'

export type Currency = {
  token: Address
  symbol: string
  // How the 3D coin of this currency looks.
  color: string
  mark: string
}

/**
 * The dollars a pot holds on Tempo. Each has six decimals. The first one is
 * the default: a payment uses it when it names no currency, and it pays the
 * fee of a change to the pot.
 */
export const currencies: Currency[] = [
  {
    token: '0x20c0000000000000000000006a37DA5C996874BE',
    symbol: 'OUSD',
    color: '#e0873a',
    mark: 'O',
  },
  {
    token: '0x20c0000000000000000000000000000000000001',
    symbol: 'alphaUSD',
    color: '#2775CA',
    mark: '$',
  },
]

export const decimals = 6

/**
 * The currency of a token. A payment with no token is in the default one. A
 * token the app no longer lists, as on an old payment, shows by its address.
 */
export const currencyOf = (token: string | undefined): Currency =>
  currencies.find((c) => c.token.toLowerCase() === token?.toLowerCase()) ??
  (token
    ? {
        token: token as Address,
        symbol: `${token.slice(0, 6)}…${token.slice(-4)}`,
        color: '#8a8a92',
        mark: '$',
      }
    : currencies[0]!)

/** A pot's glaze: `body` for the pot, `band` for its dipped foot and for the app's accents. */
export const glazes = {
  // `cream` is the default, and the name stays for pots that already have it.
  cream: { body: '#f1f0ee', band: '#b8b8bc' },
  onyx: { body: '#2b2b30', band: '#121214' },
  sky: { body: '#dfe6f5', band: '#8ea6e6' },
  rose: { body: '#f5e1e6', band: '#e39ab4' },
  lilac: { body: '#e8e2f6', band: '#a995e6' },
  mint: { body: '#dcefe9', band: '#7fc9b4' },
  butter: { body: '#f6efd3', band: '#e2c56a' },
} as const

export type Glaze = keyof typeof glazes

// `in` would also accept the names every object inherits, such as `constructor`.
export const isGlaze = (value: unknown): value is Glaze =>
  typeof value === 'string' && Object.hasOwn(glazes, value)
