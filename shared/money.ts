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

export const isGlaze = (value: unknown): value is Glaze =>
  typeof value === 'string' && value in glazes
