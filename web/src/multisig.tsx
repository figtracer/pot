// The parts that show a pot as what it is: one account that several keys
// sign for. The rule, who has signed a request and who has not, and what
// Tempo recorded when the signatures were enough.

import { useEffect, useState } from 'react'
import { currencyOf } from '../../shared/money'
import type {
  ConfigDetail,
  Member,
  PayDetail,
  Pot,
  Proposal,
  Receipt as Recorded,
} from '../../shared/types'
import { api, dollars, explorer, short } from './api'
import type { Key } from './keys'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const activeOf = (pot: Pot) => pot.members.filter((m) => m.status === 'active')

const signed = (proposal: Proposal | undefined, address: string) =>
  Boolean(proposal?.approvals.some((a) => same(a, address)))

/** The weight of the signatures a proposal has. */
export const weightOf = (pot: Pot, proposal: Proposal) =>
  proposal.approvals.reduce(
    (sum, a) => sum + (activeOf(pot).find((m) => same(m.address, a))?.weight ?? 0),
    0,
  )

/** "signatures" when every member counts once, "votes" when some count more. */
const unit = (pot: Pot) => (activeOf(pot).every((m) => m.weight === 1) ? 'signatures' : 'votes')

/** One member as a square with an initial. It fills when the member has signed. */
function Seat({ member, on }: { member: Member; on?: boolean }) {
  return (
    <i className="seat" data-on={Boolean(on)} title={member.name}>
      {member.name.slice(0, 1).toUpperCase()}
    </i>
  )
}

/** The pot's rule at a glance: how many signatures move money, and whose. */
export function Account({
  pot,
  onOpen,
  onCopy,
}: {
  pot: Pot
  onOpen: () => void
  onCopy: () => void
}) {
  const active = activeOf(pot)
  const total = active.reduce((sum, m) => sum + m.weight, 0)
  return (
    <div className="account">
      <button className="account-rule" onClick={onOpen} title="See the members">
        <span className="account-number">
          <b>{pot.threshold}</b>/{total}
        </span>
        <span className="account-text">
          <strong>
            {pot.threshold} of {total} {unit(pot)}
          </strong>
          <em>{pot.kind === 'bounty' ? 'to pay out a bounty' : 'to move any money'}</em>
        </span>
        <span className="account-crew">
          {active.map((m) => (
            <Seat key={m.address} member={m} />
          ))}
        </span>
      </button>
      <p className="account-foot">
        <button onClick={onCopy} title="Copy the address">
          {short(pot.address!)}
        </button>
        <span>multisig account on Tempo</span>
        <a href={`${explorer}/address/${pot.address}`} target="_blank" rel="noreferrer">
          explorer ↗
        </a>
      </p>
    </div>
  )
}

/** A bar with one part for each signature the rule needs. */
function Meter({ have, need }: { have: number; need: number }) {
  return (
    <div className="meter" role="img" aria-label={`${have} of ${need} signed`}>
      {Array.from({ length: need }, (_, i) => (
        <i key={i} data-on={i < have} />
      ))}
    </div>
  )
}

/**
 * Who has signed a request and who has not. A member whose key is in this
 * browser signs from their own row.
 */
export function Signers({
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
  return (
    <div className="signers">
      <Meter have={have} need={pot.threshold} />
      <p className="signers-count">
        <b>
          {have} of {pot.threshold} signed
        </b>
        <span data-done={!left}>
          {left ? `${left} more needed` : (proposal.error ?? 'Sending to Tempo…')}
        </span>
      </p>
      <ul className="signers-list">
        {activeOf(pot).map((m) => {
          const key = keys.find((k) => same(k.address, m.address))
          const on = signed(proposal, m.address)
          return (
            <li key={m.address} className="signer" data-on={on}>
              <Seat member={m} on={on} />
              <span className="signer-name">
                {m.name}
                <em>
                  {short(m.address)}
                  {m.weight > 1 ? ` · counts ×${m.weight}` : ''}
                </em>
              </span>
              {on ? (
                <span className="signer-state" data-on>
                  signed ✓
                </span>
              ) : key && left ? (
                <button
                  className={`chip ${key.self ? 'chip-go' : ''}`}
                  disabled={busy}
                  onClick={() => onApprove(key)}
                >
                  {key.self ? 'Approve' : `Approve as ${m.name}`}
                </button>
              ) : (
                <span className="signer-state">{left ? 'waiting' : 'not needed'}</span>
              )}
            </li>
          )
        })}
      </ul>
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
  const active = activeOf(pot)
  const total = active.reduce((sum, m) => sum + m.weight, 0)
  const shown = sent ?? proposal
  const have = shown ? Math.min(weightOf(pot, shown), pot.threshold) : 0
  const left = pot.threshold - have
  return (
    <div className="caption" data-live={Boolean(shown)}>
      <div className="caption-crew">
        {active.map((m) => (
          <span key={m.address} className="caption-seat" data-on={signed(shown, m.address)}>
            <Seat member={m} on={signed(shown, m.address)} />
            {m.name}
          </span>
        ))}
      </div>
      <p className="caption-line">
        {sent ? (
          <b>Signed and sent in one transaction</b>
        ) : proposal ? (
          <>
            <b>
              {have} of {pot.threshold} signed
            </b>
            {left ? ` · ${left} more to ${doing}` : ' · sending'}
          </>
        ) : (
          <>
            <b>
              {pot.threshold} of {total} {unit(pot)}
            </b>{' '}
            open this pot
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
    second: '2-digit',
  })

/**
 * A landed proposal as Tempo recorded it: one transaction from the pot's
 * address, carrying the members' signatures.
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
  const pay = proposal.kind === 'pay' ? (proposal.detail as PayDetail) : null
  const wait = failed ? '—' : '…'
  const fee = recorded?.fee
  const hash = proposal.txHash!

  return (
    <div className="receipt">
      <p className="receipt-head">
        <span>Transaction</span>
        <b>{recorded ? (recorded.ok ? 'confirmed ✓' : 'reverted') : wait}</b>
      </p>
      <dl>
        <dt>From</dt>
        <dd>
          {pot.name} <em>{short(pot.address!)}</em>
        </dd>
        {pay ? (
          <>
            <dt>To</dt>
            <dd>
              {name(pay.to)} <em>{short(pay.to)}</em>
            </dd>
            <dt>Amount</dt>
            <dd>
              ${Number(pay.amount).toFixed(2)} <em>{currencyOf(pay.token).symbol}</em>
            </dd>
          </>
        ) : (
          <>
            <dt>Does</dt>
            <dd>
              {(proposal.detail as ConfigDetail).summary} <em>updateConfig</em>
            </dd>
          </>
        )}
        <dt>Signed by</dt>
        <dd>
          {proposal.approvals.map(name).join(' + ')}{' '}
          <em>
            {proposal.approvals.length}{' '}
            {proposal.approvals.length === 1 ? 'signature' : 'signatures'}
          </em>
        </dd>
        <dt>Fee</dt>
        <dd>
          {fee ? (
            <>
              ${dollars(fee.amount).toFixed(6)} <em>paid in {currencyOf(fee.token).symbol}</em>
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
        <dt>Hash</dt>
        <dd>
          <em>
            {hash.slice(0, 14)}…{hash.slice(-10)}
          </em>
        </dd>
      </dl>
      <a className="chip" href={`${explorer}/tx/${hash}`} target="_blank" rel="noreferrer">
        Open in the explorer ↗
      </a>
    </div>
  )
}
