// How an agent's budget reads, on the pot's page, in its chat and in the
// agent's own tool. One wording for every place, so a member can compare
// what the agent printed with what they approve.

import { formatUnits } from 'viem'
import { currencyOf, decimals } from './money'
import type { BoostDetail, BudgetDetail, Proposal, RevokeDetail } from './types'

export const DAY = 86_400
export const WEEK = 7 * DAY

/** The periods a member can pick for a budget, in seconds. */
export const periods = [DAY, WEEK]

/** How long a budget can last, in days. */
export const durations = [7, 30, 90]

/** The short form of a key that a member compares with what the agent printed: "key …3f2a". */
export const fingerprint = (key: string) => `key …${key.slice(-4).toLowerCase()}`

/** Dollars as people write them: "$5", "$60" or "$3.20". Cents show only when there are any. */
export function cash(amount: string) {
  const [whole = '0', part = ''] = amount.split('.')
  const cents = part.replace(/0+$/, '')
  const head = `$${Number(whole).toLocaleString('en-US')}`
  return cents ? `${head}.${cents.padEnd(2, '0')}` : head
}

/** Base units as `cash` shows them, rounded down to the cent, so what is left never reads as more. */
export const left = (base: string) =>
  cash(formatUnits((BigInt(base) / 10_000n) * 10_000n, decimals))

/** A period in words: "a day", "a week". */
export const per = (period: number) =>
  period === DAY ? 'a day' : period === WEEK ? 'a week' : `every ${period} seconds`

/** The period that is running, in words: "today", "this week". */
export const current = (period: number) =>
  period === DAY ? 'today' : period === WEEK ? 'this week' : 'in this period'

/**
 * What an agent's request does, in plain words: "Give Claude $5 a day in OUSD, for 30 days",
 * "Claude asks for $60 once: rent a GPU for a day" or "Revoke Claude's key …3f2a".
 */
export function describeAgent(proposal: Pick<Proposal, 'kind' | 'detail' | 'createdAt'>) {
  if (proposal.kind === 'budget') {
    const { agent, amount, period, expiry, token } = proposal.detail as BudgetDetail
    const days = Math.max(1, Math.round((expiry * 1000 - proposal.createdAt) / (DAY * 1000)))
    return `Give ${agent} ${cash(amount)} ${per(period)} in ${currencyOf(token).symbol}, for ${days} ${days === 1 ? 'day' : 'days'}`
  }
  if (proposal.kind === 'boost') {
    const { agent, amount, reason } = proposal.detail as BoostDetail
    return `${agent} asks for ${cash(amount)} once: ${reason}`
  }
  const { agent, key } = proposal.detail as RevokeDetail
  return `Revoke ${agent}'s ${fingerprint(key)}`
}

/** Whether a proposal is about an agent's keys. */
export const isAgentKind = (kind: Proposal['kind']) =>
  kind === 'budget' || kind === 'boost' || kind === 'revoke'
