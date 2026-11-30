// Sends money to a pot from the person's own Tempo Wallet. The Accounts SDK
// opens Tempo's payment window, where the person signs in and approves the
// transfer. Pot never holds their key, and the pot's members approve nothing:
// anyone can put money in.

import type { Address } from '../../shared/types'

type Wallet = {
  pay: (payment: { amount: string; to: Address; token: string; note?: string }) => Promise<unknown>
}

let wallet: Wallet | null = null
let loading: Promise<Wallet> | null = null

/** Loads the SDK ahead of the press, so the window opens inside the press itself. */
export const prepare = () =>
  (loading ??= import('accounts').then(
    ({ Accounts }) => (wallet = Accounts.create({ chain: 'testnet' })),
    (error) => {
      // A failed load must not stick: the next press tries again.
      loading = null
      throw error
    },
  ))

/** Opens Tempo Wallet to send `amount` of `token` to `to`. Resolves when the transfer lands. */
export const send = (payment: { amount: string; to: Address; token: Address; note?: string }) =>
  wallet ? wallet.pay(payment) : prepare().then((ready) => ready.pay(payment))
