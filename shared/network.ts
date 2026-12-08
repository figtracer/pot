// The Tempo networks a pot can be on. A pot is on one network from the start
// and stays there: its money, its requests and its receipts are all of it.

import { Chain } from 'viem/tempo'

export const chains = { testnet: Chain.testnet, mainnet: Chain.mainnet }

export type Network = keyof typeof chains

// `in` would also accept the names every object inherits, such as `constructor`.
export const isNetwork = (value: unknown): value is Network =>
  typeof value === 'string' && Object.hasOwn(chains, value)

/** Where Tempo's explorer shows a network. */
export const explorer = (network: Network) => chains[network].blockExplorers.default.url
