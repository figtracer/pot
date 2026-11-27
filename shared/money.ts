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

/** Tempo testnet's stablecoins. Each is a dollar with six decimals. */
export const currencies: Currency[] = [
  {
    token: '0x20c0000000000000000000000000000000000001',
    symbol: 'alphaUSD',
    color: '#2775CA',
    mark: '$',
  },
  {
    token: '0x20c0000000000000000000000000000000000000',
    symbol: 'pathUSD',
    color: '#2f9e6f',
    mark: 'P',
  },
  {
    token: '0x20c0000000000000000000000000000000000002',
    symbol: 'betaUSD',
    color: '#e0873a',
    mark: 'β',
  },
  {
    token: '0x20c0000000000000000000000000000000000003',
    symbol: 'thetaUSD',
    color: '#8a6fd1',
    mark: 'θ',
  },
]

export const decimals = 6

export const currencyOf = (token: string | undefined) =>
  currencies.find((c) => c.token.toLowerCase() === token?.toLowerCase()) ?? currencies[0]!

/** A pot's glaze: `body` for the pot, `band` for its dipped foot and for the app's accents. */
export const glazes = {
  cream: { body: '#ecebe2', band: '#aab6a0' },
  sky: { body: '#dce7f3', band: '#6f9bd8' },
  rose: { body: '#f4dedb', band: '#d98a86' },
  butter: { body: '#f5eac4', band: '#d9b54a' },
  lilac: { body: '#e6def3', band: '#9a84cf' },
  mint: { body: '#d9eee2', band: '#5fae8a' },
} as const

export type Glaze = keyof typeof glazes

export const isGlaze = (value: unknown): value is Glaze =>
  typeof value === 'string' && value in glazes
