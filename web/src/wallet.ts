// Sends money to a pot from the person's own Tempo Wallet. The Accounts SDK
// opens Tempo's payment window, where the person signs in and approves the
// transfer. Pot never holds their key, and the pot's members approve nothing:
// anyone can put money in.

import type { Network } from '../../shared/network'
import type { Address } from '../../shared/types'

type Wallet = {
  pay: (payment: { amount: string; to: Address; token: string; note?: string }) => Promise<unknown>
}

// One wallet for each network, because a wallet pays on the network it was made for.
const wallets: Partial<Record<Network, Wallet>> = {}
const loading: Partial<Record<Network, Promise<Wallet>>> = {}

/** Loads the SDK ahead of the press, so the window opens inside the press itself. */
export const prepare = (network: Network) =>
  (loading[network] ??= import('accounts').then(
    ({ Accounts }) => (wallets[network] = Accounts.create({ chain: network })),
    (error) => {
      // A failed load must not stick: the next press tries again.
      delete loading[network]
      throw error
    },
  ))

/**
 * Opens Tempo Wallet on `network` to send `amount` of `token` to `to`. Resolves when the
 * transfer lands.
 */
export const send = (
  network: Network,
  payment: { amount: string; to: Address; token: Address; note?: string },
) => wallets[network]?.pay(payment) ?? prepare(network).then((ready) => ready.pay(payment))
