// Rebuilds the call that a proposal claims to make, from what the screen
// shows. A member's device signs only a request whose call it can rebuild
// here, byte for byte. The server prepares agent keys with the same encoder,
// and the device still rebuilds each one from the detail it shows.

import { encodeFunctionData, parseUnits } from 'viem'
import { Abis, AccountConfig, Actions, Addresses } from 'viem/tempo'
import { currenciesOn, currencyOf, decimals } from './money'
import type {
  Address,
  BoostDetail,
  BudgetDetail,
  ConfigDetail,
  PayDetail,
  Pot,
  Proposal,
  RevokeDetail,
} from './types'

/** The type of key that an agent holds: secp256k1. */
const SECP256K1 = 0

/**
 * The call to Tempo's account keychain that an agent's request makes. A budget and a boost
 * authorize the agent's key with one limit, in the token that pays the fee too. A boost has no
 * period, so its limit is spent once. Any call is allowed: the limit is the guard.
 */
export function keychainCall(
  kind: 'budget' | 'boost' | 'revoke',
  detail: BudgetDetail | BoostDetail | RevokeDetail,
) {
  if (kind === 'revoke')
    return Actions.accessKey.revoke.call({ accessKey: (detail as RevokeDetail).key })
  const { key, token, amount, expiry } = detail as BudgetDetail | BoostDetail
  const period = kind === 'budget' ? (detail as BudgetDetail).period : 0
  return {
    to: Addresses.accountKeychain as Address,
    data: encodeFunctionData({
      abi: Abis.accountKeychain,
      functionName: 'authorizeKey',
      args: [
        key,
        SECP256K1,
        {
          expiry: BigInt(expiry),
          enforceLimits: true,
          limits: [{ token, amount: parseUnits(amount, decimals), period: BigInt(period) }],
          allowAnyCalls: true,
          allowedCalls: [],
        },
      ],
    }),
  }
}

/** The token of a payment or a key's limit, if the pot's network has it. */
function heldBy(pot: Pot, token: string | undefined) {
  const { token: address } = currencyOf(token)
  if (!currenciesOn(pot.network).some((c) => c.token.toLowerCase() === address.toLowerCase()))
    throw new Error(`A pot on ${pot.network} does not hold ${address}.`)
  return address
}

/**
 * The one call that a proposal makes, rebuilt from its detail. A token that the pot's network
 * does not list fails here, so a device never signs a payment or a limit in a token that the
 * pot cannot hold on its network.
 */
function expected(pot: Pot, proposal: Proposal) {
  if (proposal.kind === 'pay') {
    const detail = proposal.detail as PayDetail
    return Actions.token.transfer.call({
      amount: parseUnits(detail.amount, decimals),
      to: detail.to,
      token: heldBy(pot, detail.token),
    })
  }
  if (proposal.kind === 'config')
    return Actions.accounts.updateConfig.call({
      currentConfig: AccountConfig.fromRpc(pot.config as never),
      nextConfig: proposal.detail as ConfigDetail,
    })
  if (proposal.kind !== 'revoke') heldBy(pot, (proposal.detail as BudgetDetail | BoostDetail).token)
  return keychainCall(proposal.kind, proposal.detail as BudgetDetail | BoostDetail | RevokeDetail)
}

/**
 * Whether the request that the server prepared makes exactly the call that the proposal
 * claims, and nothing else. A detail that cannot be encoded matches nothing.
 */
export function matches(
  pot: Pot,
  proposal: Proposal,
  request: { calls?: { to: Address; data: string }[] },
) {
  const [call, ...extra] = request.calls ?? []
  if (!call || extra.length) return false
  let rebuilt: { to: string; data: string }
  try {
    rebuilt = expected(pot, proposal)
  } catch {
    return false
  }
  return (
    call.to.toLowerCase() === rebuilt.to.toLowerCase() &&
    call.data.toLowerCase() === rebuilt.data.toLowerCase()
  )
}
