// The parts that show a pot as what it is: one account that several people
// approve for. Who is in it and how many must approve, who has approved a
// request, and what Tempo recorded when the approvals were enough.

import { useEffect, useState } from 'react'
import { currencyOf } from '../../shared/money'
import { explorer } from '../../shared/network'
import type { Member, Pot, Proposal, Receipt as Recorded } from '../../shared/types'
import { api, dollars, short } from './api'
import type { Key } from './keys'
import { Button } from './ui'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const activeOf = (pot: Pot) => pot.members.filter((m) => m.status === 'active')

const approved = (proposal: Proposal | undefined, address: string) =>
  Boolean(proposal?.approvals.some((a) => same(a, address)))

/** The weight of the approvals a proposal has. */
export const weightOf = (pot: Pot, proposal: Proposal) =>
  proposal.approvals.reduce(
    (sum, a) => sum + (activeOf(pot).find((m) => same(m.address, a))?.weight ?? 0),
    0,
  )

/** The rule in a few words: "Any 2 of 3", or "3 of 5 votes" when some members count more. */
const ruleOf = (pot: Pot) => {
  const active = activeOf(pot)
  const total = active.reduce((sum, m) => sum + m.weight, 0)
  return active.every((m) => m.weight === 1)
    ? `Any ${pot.threshold} of ${total}`
    : `${pot.threshold} of ${total} votes`
}

/** One member as a square with an initial. It fills when the member has approved. */
function Seat({ member, on, tick }: { member: Member; on?: boolean; tick?: boolean }) {
  return (
    <i className="seat" data-on={Boolean(on)} title={member.name}>
      {on && tick ? '✓' : member.name.slice(0, 1).toUpperCase()}
    </i>
  )
}

/** Who is in the pot and how many of them must approve. It opens the members. */
export function People({
  pot,
  wants,
  onOpen,
}: {
  pot: Pot
  // People who asked to join and wait for the members.
  wants: number
  onOpen: () => void
}) {
  const active = activeOf(pot)
  return (
    <button className="people" onClick={onOpen} title="Members, invites and the account">
      <span className="people-seats">
        {active.slice(0, 6).map((m) => (
          <Seat key={m.address} member={m} />
        ))}
        {active.length > 6 ? <i className="seat">+{active.length - 6}</i> : null}
      </span>
      <span className="people-rule">
        <strong>{ruleOf(pot)}</strong>
        <em>approve each payment</em>
      </span>
      {wants ? <b className="people-wants">{wants} to let in</b> : null}
      <span className="people-go" aria-hidden>
        ›
      </span>
    </button>
  )
}

/**
 * A request's approvals: every member, ticked when they have approved, and
 * how many are left. A member whose key is in this browser approves here.
 */
export function Approvals({
  pot,
  proposal,
  keys,
  busy,
  onApprove,
}: {
  pot: Pot
  proposal: Proposal
  keys: Key[]
  busy: boolean
  onApprove: (key: Key) => void
}) {
  const have = Math.min(weightOf(pot, proposal), pot.threshold)
  const left = pot.threshold - have
  // Where a member counts for more than one, the numbers are votes, not people.
  const weighted = activeOf(pot).some((m) => m.weight > 1)
  const waiting = keys.filter((k) => !approved(proposal, k.address))
  const mine = waiting.find((k) => k.self)
  const friends = waiting.filter((k) => !k.self)
  return (
    <div className="approvals">
      <ul className="approvals-seats">
        {activeOf(pot).map((m) => {
          const on = approved(proposal, m.address)
          return (
            <li key={m.address} data-on={on}>
              <Seat member={m} on={on} tick />
              {m.name}
              {m.weight > 1 ? ` ×${m.weight}` : ''}
            </li>
          )
        })}
      </ul>
      <p className="approvals-count">
        <b>
          {have} of {pot.threshold} {weighted ? 'votes' : 'approved'}
        </b>
        <span>
          {left
            ? weighted
              ? `${left} more ${left === 1 ? 'vote' : 'votes'} to send it`
              : `${left} more to send it`
            : (proposal.error ?? 'Sending…')}
        </span>
      </p>
      {left && mine ? (
        <Button tone="go" disabled={busy} onClick={() => onApprove(mine)}>
          Approve
        </Button>
      ) : null}
      {left && friends.length ? (
        <div className="approvals-friends">
          {friends.map((k) => (
            <button key={k.address} className="chip" disabled={busy} onClick={() => onApprove(k)}>
              Approve as {k.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** One line under the 3D pot: the rule, or how far the open request is. */
export function Caption({
  pot,
  proposal,
  doing,
  sent,
}: {
  pot: Pot
  // The open request the pot shows, when there is one.
  proposal?: Proposal
  // What that request does, in lower case: "pay $20.00 to Bruno".
  doing?: string
  // The request that has just landed, while the pot breaks.
  sent?: Proposal
}) {
  const shown = sent ?? proposal
  const have = shown ? Math.min(weightOf(pot, shown), pot.threshold) : 0
  const left = pot.threshold - have
  // A big group shows as seats only, and at most eight of them, so the line stays under the
  // pot. The count below it says the rest.
  const crew = activeOf(pot)
  const named = crew.length <= 4
  return (
    <div className="caption" data-live={Boolean(shown)}>
      <div className="caption-crew">
        {crew.slice(0, 8).map((m) => (
          <span key={m.address} className="caption-seat" data-on={approved(shown, m.address)}>
            <Seat member={m} on={approved(shown, m.address)} />
            {named ? m.name : null}
          </span>
        ))}
        {crew.length > 8 ? <span className="caption-seat">+{crew.length - 8}</span> : null}
      </div>
      <p className="caption-line">
        {sent ? (
          <b>Approved and sent in one transaction</b>
        ) : proposal ? (
          <>
            <b>
              {have} of {pot.threshold} approved
            </b>
            <span>{left ? ` · ${left} more to ${doing}` : ' · sending'}</span>
          </>
        ) : (
          <>
            <b>{ruleOf(pot)}</b> open this pot
          </>
        )}
      </p>
    </div>
  )
}

const clock = (at: number) =>
  new Date(at).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })

/**
 * A landed proposal as Tempo recorded it: one transaction from the pot's
 * address, which carries the members' signatures.
 */
export function Receipt({ pot, proposal }: { pot: Pot; proposal: Proposal }) {
  const [recorded, setRecorded] = useState<Recorded | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    api<Recorded>(`/proposals/${proposal.id}/receipt`).then(
      (next) => live && setRecorded(next),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [proposal.id])

  const name = (address: string) =>
    pot.members.find((m) => same(m.address, address))?.name ?? short(address)
  const wait = failed ? '—' : '…'
  const fee = recorded?.fee

  return (
    <div className="receipt">
      <p className="receipt-head">
        <span>One transaction on Tempo</span>
        <b>{recorded ? (recorded.ok ? 'confirmed ✓' : 'reverted') : wait}</b>
      </p>
      <dl>
        <dt>Signed by</dt>
        <dd>{proposal.approvals.map(name).join(' + ')}</dd>
        <dt>Fee</dt>
        <dd>
          {fee ? (
            <>
              ${dollars(fee.amount).toFixed(6)} <em>{currencyOf(fee.token).symbol}</em>
            </>
          ) : (
            wait
          )}
        </dd>
        <dt>Block</dt>
        <dd>
          {recorded ? (
            <>
              {recorded.block.toLocaleString('en-US')}{' '}
              {recorded.at ? <em>{clock(recorded.at)}</em> : null}
            </>
          ) : (
            wait
          )}
        </dd>
      </dl>
      <a
        className="chip"
        href={`${explorer(pot.network)}/tx/${proposal.txHash}`}
        target="_blank"
        rel="noreferrer"
      >
        See it in the explorer ↗
      </a>
    </div>
  )
}
