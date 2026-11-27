// One pot: its lobby while friends join, then the pot itself, where
// members propose payments and turn their keys to approve them.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isAddress } from 'viem'
import type { ConfigDetail, Member, PayDetail, Pot, Proposal } from '../../shared/types'
import { api, explorer, known, remember, short, usd } from './api'
import {
  asMember,
  createLocal,
  createPasskey,
  held,
  type Key as HeldKey,
  passkeysWork,
  self,
  sign,
} from './keys'
import type { Shell } from './main'
import { withDirector } from './Scene'
import { Device, Key, Lcd, Lock, Stage, Tabs, Tray } from './ui'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const ago = (at: number) => {
  const seconds = Math.max(1, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return 'now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/** How the pot's rule reads: "2 of 3" when every member counts the same. */
function rule(pot: Pot, threshold = pot.threshold) {
  const active = pot.members.filter((m) => m.status === 'active')
  const total = active.reduce((sum, m) => sum + m.weight, 0)
  return active.every((m) => m.weight === 1)
    ? `${threshold} of ${active.length}`
    : `${threshold} of ${total} votes`
}

export function PotPage({ id, go, say }: Shell & { id: string }) {
  const [pot, setPot] = useState<Pot | null>(null)
  const [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(
    () =>
      api(`/pots/${id}`)
        .then((next) => {
          setPot(next)
          remember({ id: next.id, name: next.name })
        })
        .catch(() => setPot((current) => (current ? current : (setMissing(true), null)))),
    [id],
  )

  // The pot changes when other members act, so ask the server often.
  useEffect(() => {
    load()
    const timer = setInterval(() => document.hidden || load(), 2000)
    return () => clearInterval(timer)
  }, [load])

  async function run(label: string, task: () => Promise<Pot | void>) {
    setBusy(label)
    try {
      const next = await task()
      if (next) setPot(next)
    } catch (error) {
      say(error)
    } finally {
      setBusy(null)
    }
  }

  if (!pot)
    return (
      <Stage onHome={() => go('/')}>
        <Device>
          <Lcd>
            <div className="lcd-top">
              <span>POT</span>
              <span>{missing ? 'NOT FOUND' : 'LOADING'}</span>
            </div>
            <div className="lcd-big lcd-word">{missing ? 'no such pot' : '…'}</div>
          </Lcd>
          <div className="pad pad-home">
            <Key span={4} onClick={() => go('/')}>
              BACK
            </Key>
          </div>
        </Device>
      </Stage>
    )

  const props = { pot, busy, run, say }
  return (
    <Stage onHome={() => go('/')}>
      {pot.status === 'lobby' ? <Lobby {...props} /> : <Open {...props} />}
    </Stage>
  )
}

type Props = {
  pot: Pot
  busy: string | null
  run: (label: string, task: () => Promise<Pot | void>) => Promise<void>
  say: Shell['say']
}

/** Makes the key for the person at this browser, or returns the one they have. */
async function myKey(name: string, browserKey: boolean) {
  return self() ?? (browserKey ? createLocal(name, true) : createPasskey(name))
}

function copy(text: string, say: Shell['say'], what: string) {
  navigator.clipboard.writeText(text).then(
    () => say(`${what} copied.`),
    () => say(text),
  )
}

/** The name field and switch for someone who has no key in this browser yet. */
function Newcomer({
  name,
  setName,
  browserKey,
  setBrowserKey,
}: {
  name: string
  setName: (name: string) => void
  browserKey: boolean
  setBrowserKey: (on: boolean) => void
}) {
  return (
    <>
      <div className="lcd-fields">
        <label>
          <span>you</span>
          <input
            value={name}
            maxLength={24}
            placeholder="your name"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </div>
      {passkeysWork() ? (
        <button className="link lcd-link" onClick={() => setBrowserKey(!browserKey)}>
          {browserKey ? 'use a passkey' : 'no passkey? use a browser key'}
        </button>
      ) : null}
    </>
  )
}

function Lobby({ pot, busy, run, say }: Props) {
  const mine = held(pot)
  const creatorToken = known().find((p) => p.id === pot.id)?.creatorToken
  const joined = mine.length > 0
  const [name, setName] = useState(self()?.name ?? '')
  const [browserKey, setBrowserKey] = useState(!passkeysWork())
  const [weights, setWeights] = useState<Record<string, number>>({})
  const [chosen, setChosen] = useState<number | null>(null)

  const total = pot.members.reduce((sum, m) => sum + (weights[m.address] ?? 1), 0)
  // More than half is the usual rule for a group, until the creator picks another.
  const threshold = Math.min(chosen ?? Math.floor(total / 2) + 1, total)
  const even = pot.members.every((m) => (weights[m.address] ?? 1) === 1)
  const link = location.href

  // An empty, whole pot waits while the lobby fills.
  useEffect(
    () =>
      withDirector((director) => {
        director.setBalance(null)
        director.setProgress(0)
        director.setRepairs(0)
      }),
    [],
  )

  const join = () =>
    run('Joining', async () => {
      const key = await myKey(name.trim() || 'Friend', browserKey)
      return api(`/pots/${pot.id}/members`, asMember(key))
    })

  const seal = () =>
    run('Closing the lobby', () =>
      api(`/pots/${pot.id}/seal`, { threshold, weights, creatorToken }),
    )

  return (
    <>
      <Device>
        <Lcd>
          <div className="lcd-top">
            <span>{pot.name}</span>
            <span>LOBBY</span>
          </div>
          <div className="lcd-big">
            {pot.members.length}
            <small> joined</small>
          </div>
          {joined ? (
            <div className="lcd-line">
              {busy ??
                (creatorToken
                  ? `Close the lobby when everyone is in. Rule: ${threshold} of ${even ? pot.members.length : `${total} votes`}.`
                  : 'You are in. Waiting for the lobby to close.')}
            </div>
          ) : (
            <Newcomer {...{ name, setName, browserKey, setBrowserKey }} />
          )}
        </Lcd>

        <div className="locks">
          {pot.members.map((m) => (
            <Lock
              key={m.address}
              name={m.name}
              on
              tag={(weights[m.address] ?? 1) > 1 ? `×${weights[m.address]}` : undefined}
            />
          ))}
          <Lock name="next" on={false} />
        </div>

        <div className="pad pad-home">
          {!joined ? (
            <Key tone="go" span={4} disabled={Boolean(busy)} onClick={join}>
              JOIN THIS POT
            </Key>
          ) : creatorToken ? (
            <>
              <Key span={1} disabled={threshold <= 1} onClick={() => setChosen(threshold - 1)}>
                −
              </Key>
              <div className="readout span-2">
                <b>{threshold}</b> must approve
              </div>
              <Key span={1} disabled={threshold >= total} onClick={() => setChosen(threshold + 1)}>
                +
              </Key>
              <Key tone="sage" span={2} onClick={() => copy(link, say, 'Invite link')}>
                COPY INVITE
              </Key>
              <Key tone="go" span={2} disabled={Boolean(busy)} onClick={seal}>
                CLOSE LOBBY
              </Key>
            </>
          ) : (
            <Key tone="sage" span={4} onClick={() => copy(link, say, 'Invite link')}>
              COPY INVITE
            </Key>
          )}
        </div>
      </Device>

      <Tray>
        <h2>Who is in</h2>
        <ul className="rows">
          {pot.members.map((m) => (
            <li key={m.address} className="row">
              <span className="avatar">{m.name.slice(0, 1).toUpperCase()}</span>
              <span className="row-main">
                {m.name}
                {mine.some((k) => same(k.address, m.address) && k.self) ? <em> you</em> : null}
              </span>
              {creatorToken ? (
                <button
                  className="chip"
                  title="How much this member's approval counts"
                  onClick={() =>
                    setWeights({ ...weights, [m.address]: ((weights[m.address] ?? 1) % 3) + 1 })
                  }
                >
                  counts ×{weights[m.address] ?? 1}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="fine fine-tray">
          The pot gets its address when the lobby closes. Until then nothing is on the chain and
          nobody can send it money.
        </p>
        {creatorToken ? (
          <p className="fine fine-tray">
            Tap a member's count to make their approval worth more. With you at ×2 and two others at
            ×1, a rule of 2 lets you act alone and lets them act together.
          </p>
        ) : null}
      </Tray>
    </>
  )
}

function Open({ pot, busy, run, say }: Props) {
  const mine = held(pot)
  const me = mine.find((k) => k.self)
  const active = pot.members.filter((m) => m.status === 'active')
  const pending = pot.members.filter((m) => m.status === 'pending')
  const voters = mine.filter((k) => k.status === 'active')
  const proposer = voters.find((k) => k.self) ?? voters[0]

  const [tab, setTab] = useState<'activity' | 'members'>('activity')
  const [amount, setAmount] = useState('')
  const [to, setTo] = useState('')
  const [memo, setMemo] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [name, setName] = useState(self()?.name ?? '')
  const [browserKey, setBrowserKey] = useState(!passkeysWork())

  const open = useMemo(
    () =>
      pot.proposals.filter((p) => p.status === 'open').sort((a, b) => a.createdAt - b.createdAt),
    [pot.proposals],
  )
  // Keep a proposal on the pot's face for a moment after it lands, so the
  // last key is seen to turn.
  const [landed, setLanded] = useState<string | null>(null)
  const wasOpen = useRef(new Set<string>())
  useEffect(() => {
    const done = pot.proposals.find((p) => p.status === 'sent' && wasOpen.current.has(p.id))
    wasOpen.current = new Set(open.map((p) => p.id))
    if (!done) return
    setLanded(done.id)
    const paid = done.kind === 'pay' ? Number((done.detail as PayDetail).amount) : 0
    withDirector((director) => director.land(paid))
    const timer = setTimeout(() => setLanded(null), 3200)
    return () => clearTimeout(timer)
  }, [pot.proposals, open])
  const shown = pot.proposals.find((p) => p.id === landed)
  const focus = open.find((p) => p.id === picked) ?? open[0]
  const composing = amount !== ''
  const who = (address: string) => pot.members.find((m) => same(m.address, address))?.name
  const ready = composing && Number(amount) > 0 && isAddress(to)

  const press = useCallback((digit: string) => {
    setAmount((current) => {
      if (digit === 'C') return ''
      if (digit === '⌫') return current.slice(0, -1)
      if (digit === '.') return current.includes('.') ? current : `${current || '0'}.`
      const next = current === '0' ? digit : current + digit
      // Dollars with at most six decimals, as the token has.
      return /^\d{1,9}(\.\d{0,6})?$/.test(next) ? next : current
    })
  }, [])

  // Number keys on a real keyboard work as the pot's keys do.
  useEffect(() => {
    if (!proposer) return
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey) return
      if (/^[0-9.]$/.test(event.key)) press(event.key)
      else if (event.key === 'Backspace') press('⌫')
      else if (event.key === 'Escape') press('C')
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [press, proposer])

  const propose = (body: Record<string, unknown>, label = 'Preparing') =>
    run(label, async () => {
      const next = await api(`/pots/${pot.id}/proposals`, { ...body, by: proposer!.address })
      setTab('activity')
      return next
    })

  const pay = () =>
    propose({ kind: 'pay', to, amount: amount.replace(/\.$/, ''), memo }).then(() => {
      setAmount('')
      setTo('')
      setMemo('')
    })

  const approve = (proposal: Proposal, key: HeldKey) =>
    run(key.self ? 'Waiting for your key' : `Turning ${key.name}'s key`, async () => {
      const signature = await sign(pot, proposal, key)
      return api(`/proposals/${proposal.id}/approvals`, { address: key.address, signature })
    })

  const fund = () => run('Adding test money', () => api(`/pots/${pot.id}/fund`, {}))

  const ask = () =>
    run('Asking to join', async () => {
      const key = await myKey(name.trim() || 'Friend', browserKey)
      return api(`/pots/${pot.id}/members`, asMember(key))
    })

  const canTurn = (member: Member) => {
    const key = voters.find((k) => same(k.address, member.address))
    if (!focus || !key || busy || focus.approvals.some((a) => same(a, member.address))) return
    return () => approve(focus, key)
  }

  const mainKey = composing
    ? { label: 'PROPOSE', on: ready && !busy, act: pay }
    : focus && me && me.status === 'active' && !focus.approvals.some((a) => same(a, me.address))
      ? { label: 'APPROVE', on: !busy, act: () => approve(focus, me) }
      : { label: 'PAY', on: false, act: () => {} }

  const title = (p: Proposal) =>
    p.kind === 'pay'
      ? `$${usd(String(Math.round(Number((p.detail as PayDetail).amount) * 1e6)))} → ${who((p.detail as PayDetail).to) ?? short((p.detail as PayDetail).to)}`
      : (p.detail as ConfigDetail).summary

  const weightOf = (p: Proposal) =>
    p.approvals.reduce((sum, a) => sum + (active.find((m) => same(m.address, a))?.weight ?? 0), 0)

  // The 3D pot follows the pot's state: coins for the balance, cracks for the
  // approvals so far, one gold seam for each proposal that has landed.
  const dollars = pot.balance == null ? null : Number(BigInt(pot.balance)) / 1e6
  const progress = focus ? weightOf(focus) / pot.threshold : 0
  const first = useRef(true)
  useEffect(() => {
    const instant = first.current
    first.current = false
    withDirector((director) => director.setBalance(dollars, instant))
  }, [dollars])
  useEffect(() => {
    if (!landed) withDirector((director) => director.setProgress(progress))
  }, [progress, landed])
  useEffect(() => {
    const repairs = pot.proposals.filter((p) => p.status === 'sent').length
    withDirector((director) => director.setRepairs(repairs))
    // Only at first sight of the pot: later repairs are shown as they happen.
  }, [pot.id])

  const status = busy
    ? busy
    : composing
      ? isAddress(to)
        ? `Needs ${rule(pot)} to send.`
        : 'Pick who gets paid.'
      : shown
        ? `SENT · ${title(shown)}`
        : focus
          ? `${title(focus)} · ${weightOf(focus)}/${pot.threshold} keys turned`
          : pot.balance === '0'
            ? 'Empty. Add test money to start.'
            : proposer
              ? 'Type an amount to pay someone.'
              : 'You are watching this pot.'

  return (
    <>
      <Device>
        <Lcd>
          <div className="lcd-top">
            <span>{pot.name}</span>
            <span>{rule(pot)} APPROVE</span>
          </div>
          <div className="lcd-big" data-dim={composing ? undefined : pot.balance == null}>
            <small>$</small>
            {composing ? amount : usd(pot.balance)}
            {composing ? <i className="caret" /> : null}
          </div>
          {composing ? (
            <div className="lcd-fields">
              <label>
                <span>to</span>
                <input
                  value={to}
                  placeholder="0x address"
                  spellCheck={false}
                  onChange={(e) => setTo(e.target.value.trim())}
                />
              </label>
              <div className="picks">
                {active.map((m) => (
                  <button
                    key={m.address}
                    data-on={same(m.address, to)}
                    onClick={() => setTo(m.address)}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
              <label>
                <span>for</span>
                <input
                  value={memo}
                  maxLength={60}
                  placeholder="dinner"
                  onChange={(e) => setMemo(e.target.value)}
                />
              </label>
            </div>
          ) : !proposer && !mine.length ? (
            <Newcomer {...{ name, setName, browserKey, setBrowserKey }} />
          ) : null}
          <div className="lcd-line">{status}</div>
        </Lcd>

        <div className="locks" data-many={active.length > 6} data-landed={Boolean(shown)}>
          {active.map((m) => {
            const key = mine.find((k) => same(k.address, m.address))
            const turn = canTurn(m)
            return (
              <Lock
                key={m.address}
                name={m.name}
                on={Boolean((shown ?? focus)?.approvals.some((a) => same(a, m.address)))}
                tag={m.weight > 1 ? `×${m.weight}` : key?.self ? 'you' : undefined}
                hint={turn ? `Approve as ${m.name}` : undefined}
                onClick={turn}
              />
            )
          })}
        </div>

        {proposer ? (
          <div className="pad">
            {['7', '8', '9', 'C', '4', '5', '6', '⌫', '1', '2', '3', '.'].map((d) => (
              <Key key={d} tone={/\d/.test(d) ? 'plain' : 'sage'} onClick={() => press(d)}>
                {d}
              </Key>
            ))}
            <Key onClick={() => press('0')}>0</Key>
            <Key onClick={() => (press('0'), press('0'))}>00</Key>
            <Key tone="go" span={2} disabled={!mainKey.on} onClick={mainKey.act}>
              {mainKey.label}
            </Key>
          </div>
        ) : (
          <div className="pad pad-home">
            {mine.length ? (
              <div className="readout span-4">Waiting for the members to add you.</div>
            ) : (
              <Key tone="go" span={4} disabled={Boolean(busy)} onClick={ask}>
                ASK TO JOIN
              </Key>
            )}
          </div>
        )}
      </Device>

      <Tray>
        <Tabs
          value={tab}
          onChange={setTab}
          options={[
            { id: 'activity', label: 'Activity', badge: open.length },
            { id: 'members', label: 'Members', badge: pending.length },
          ]}
        />

        {tab === 'activity' ? (
          <>
            {pot.demo ? (
              <p className="note">
                Demo pot. Bea and Caio's keys live in this browser, so you can tap their locks to
                approve as them.
              </p>
            ) : null}
            {pot.balance === '0' ? (
              <button className="wide" disabled={Boolean(busy)} onClick={fund}>
                Add test money
              </button>
            ) : null}
            {pot.proposals.length ? (
              <ul className="tickets">
                {pot.proposals.map((p) => {
                  const mineLeft = voters.filter(
                    (k) => !p.approvals.some((a) => same(a, k.address)),
                  )
                  return (
                    <li
                      key={p.id}
                      className="ticket"
                      data-status={p.status}
                      data-focus={focus?.id === p.id}
                      onClick={() => p.status === 'open' && setPicked(p.id)}
                    >
                      <div className="ticket-head">
                        <span className="ticket-kind">{p.kind === 'pay' ? 'PAY' : 'RULE'}</span>
                        <span className="ticket-title">{title(p)}</span>
                      </div>
                      <div className="ticket-meta">
                        {p.kind === 'pay' && (p.detail as PayDetail).memo
                          ? `${(p.detail as PayDetail).memo} · `
                          : ''}
                        by {who(p.by) ?? short(p.by)} · {ago(p.createdAt)}
                      </div>
                      <div className="ticket-foot">
                        {p.status === 'open' ? (
                          <>
                            <span className="dots">
                              {Array.from({ length: pot.threshold }, (_, i) => (
                                <i key={i} data-on={i < weightOf(p)} />
                              ))}
                            </span>
                            <span className="ticket-acts">
                              {proposer && same(p.by, proposer.address) ? (
                                <button
                                  className="link"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    run('Cancelling', () =>
                                      api(`/proposals/${p.id}/cancel`, { by: proposer.address }),
                                    )
                                  }}
                                >
                                  cancel
                                </button>
                              ) : null}
                              {mineLeft.map((k) => (
                                <button
                                  key={k.address}
                                  className="chip chip-go"
                                  disabled={Boolean(busy)}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    approve(p, k)
                                  }}
                                >
                                  {k.self ? 'Approve' : `as ${k.name}`}
                                </button>
                              ))}
                            </span>
                          </>
                        ) : p.status === 'sent' ? (
                          <>
                            <span className="stamp">SENT</span>
                            {p.txHash ? (
                              <a
                                href={`${explorer}/tx/${p.txHash}`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                receipt ↗
                              </a>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <span className="stamp stamp-off">
                              {p.status === 'void' ? 'VOID' : 'FAILED'}
                            </span>
                            <span className="ticket-error">{p.error}</span>
                          </>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className="fine fine-tray">
                Nothing yet. Type an amount on the pot and propose a payment.
              </p>
            )}
          </>
        ) : (
          <>
            <ul className="rows">
              {[...active, ...pending].map((m) => {
                const key = mine.find((k) => same(k.address, m.address))
                return (
                  <li key={m.address} className="row">
                    <span className="avatar">{m.name.slice(0, 1).toUpperCase()}</span>
                    <span className="row-main">
                      {m.name}
                      {key?.self ? <em> you</em> : key ? <em> demo</em> : null}
                      {m.weight > 1 ? <em> ×{m.weight}</em> : null}
                      {m.status === 'pending' ? <em> asked to join</em> : null}
                    </span>
                    {!proposer ? null : m.status === 'pending' ? (
                      <button
                        className="chip chip-go"
                        disabled={Boolean(busy)}
                        onClick={() => propose({ kind: 'add', member: m.address })}
                      >
                        propose
                      </button>
                    ) : active.length > 1 ? (
                      <button
                        className="chip"
                        disabled={Boolean(busy)}
                        onClick={() => propose({ kind: 'remove', member: m.address })}
                      >
                        remove
                      </button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
            {proposer ? <Threshold pot={pot} busy={busy} propose={propose} /> : null}
            <div className="pair">
              <button className="wide" onClick={() => copy(location.href, say, 'Invite link')}>
                Copy invite link
              </button>
              <button className="wide" disabled={Boolean(busy)} onClick={fund}>
                Add test money
              </button>
            </div>
            <p className="fine fine-tray">
              The pot's address is{' '}
              <a href={`${explorer}/address/${pot.address}`} target="_blank" rel="noreferrer">
                {short(pot.address!)}
              </a>
              . It stays the same when members change.{' '}
              <button className="link" onClick={() => copy(pot.address!, say, 'Address')}>
                copy
              </button>
            </p>
          </>
        )}
      </Tray>
    </>
  )
}

/** Proposes a new number of approvals. The members approve it like a payment. */
function Threshold({
  pot,
  busy,
  propose,
}: {
  pot: Pot
  busy: string | null
  propose: (body: Record<string, unknown>) => Promise<void>
}) {
  const [value, setValue] = useState(pot.threshold)
  const max = pot.members
    .filter((m) => m.status === 'active')
    .map((m) => m.weight)
    .sort((a, b) => b - a)
    .slice(0, 8)
    .reduce((sum, w) => sum + w, 0)
  useEffect(() => setValue(pot.threshold), [pot.threshold])

  return (
    <div className="stepper">
      <span>Approvals needed</span>
      <button disabled={value <= 1} onClick={() => setValue(value - 1)}>
        −
      </button>
      <b>{value}</b>
      <button disabled={value >= max} onClick={() => setValue(value + 1)}>
        +
      </button>
      {value !== pot.threshold ? (
        <button
          className="chip chip-go"
          disabled={Boolean(busy)}
          onClick={() => propose({ kind: 'threshold', threshold: value })}
        >
          propose
        </button>
      ) : null}
    </div>
  )
}
