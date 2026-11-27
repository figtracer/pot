// One pot: its lobby while friends join, then the pot itself. The pot on
// screen is the interface: members knock on it to approve, and everything
// that needs typing opens in a sheet.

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
import { setKnock, withDirector } from './Scene'
import { Button, Face, Field, Foot, Head, Page, Sheet, Tabs } from './ui'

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
      <Page onHome={() => go('/')}>
        <Head>
          <h1 className="hero">{missing ? 'No such pot' : ' '}</h1>
          {missing ? <p className="sub">The link may be wrong, or the pot is gone.</p> : null}
        </Head>
      </Page>
    )

  const props = { pot, busy, run, say, go }
  return pot.status === 'lobby' ? <Lobby {...props} /> : <Open {...props} />
}

type Props = {
  pot: Pot
  busy: string | null
  run: (label: string, task: () => Promise<Pot | void>) => Promise<void>
  say: Shell['say']
  go: Shell['go']
}

function copy(text: string, say: Shell['say'], what: string) {
  navigator.clipboard.writeText(text).then(
    () => say(`${what} copied.`),
    () => say(text),
  )
}

/** A sheet that asks a newcomer for a name and makes their key. */
function JoinSheet({
  title,
  action,
  busy,
  onClose,
  onJoin,
}: {
  title: string
  action: string
  busy: string | null
  onClose: () => void
  onJoin: (key: HeldKey) => void
}) {
  const me = self()
  const [name, setName] = useState(me?.name ?? '')
  const [browserKey, setBrowserKey] = useState(!passkeysWork())
  const [failed, setFailed] = useState<string | null>(null)

  async function join() {
    try {
      const label = name.trim() || 'Friend'
      onJoin(me ?? (browserKey ? createLocal(label, true) : await createPasskey(label)))
    } catch {
      setFailed('The passkey prompt was closed. Try again, or use a browser key.')
    }
  }

  return (
    <Sheet title={title} onClose={onClose}>
      {me ? null : (
        <Field
          label="You"
          autoFocus
          value={name}
          maxLength={24}
          placeholder="your name"
          onChange={(e) => setName(e.target.value)}
        />
      )}
      <p className="fine">
        {failed ??
          (me
            ? `You will join as ${me.name}.`
            : browserKey
              ? 'Your key will be stored in this browser.'
              : 'You will make a passkey with Face ID, Touch ID or a security key.')}{' '}
        {!me && passkeysWork() ? (
          <button className="quiet" onClick={() => setBrowserKey(!browserKey)}>
            {browserKey ? 'Use a passkey' : 'Use a browser key instead'}
          </button>
        ) : null}
      </p>
      <Button tone="go" disabled={Boolean(busy)} onClick={join}>
        {busy ?? action}
      </Button>
    </Sheet>
  )
}

function Lobby({ pot, busy, run, say, go }: Props) {
  const mine = held(pot)
  const creatorToken = known().find((p) => p.id === pot.id)?.creatorToken
  const joined = mine.length > 0
  const [weights, setWeights] = useState<Record<string, number>>({})
  const [chosen, setChosen] = useState<number | null>(null)
  const [joining, setJoining] = useState(false)

  const total = pot.members.reduce((sum, m) => sum + (weights[m.address] ?? 1), 0)
  // More than half is the usual rule for a group, until the creator picks another.
  const threshold = Math.min(chosen ?? Math.floor(total / 2) + 1, total)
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

  const join = (key: HeldKey) => {
    setJoining(false)
    run('Joining…', () => api(`/pots/${pot.id}/members`, asMember(key)))
  }

  const seal = () =>
    run('Closing the lobby…', () =>
      api(`/pots/${pot.id}/seal`, { threshold, weights, creatorToken }),
    )

  return (
    <Page onHome={() => go('/')}>
      <Head>
        <p className="label">{pot.name} · lobby</p>
        <h1 className="hero">
          {pot.members.length} {pot.members.length === 1 ? 'friend' : 'friends'} in
        </h1>
        <p className="sub">
          {busy ??
            (creatorToken
              ? 'Send the link. Close the lobby when everyone is here.'
              : joined
                ? 'You are in. Waiting for the lobby to close.'
                : 'Join, and this pot is yours too.')}
        </p>
      </Head>

      <Foot>
        <div className="crew">
          {pot.members.map((m) => {
            const weight = weights[m.address] ?? 1
            return (
              <Face
                key={m.address}
                name={m.name}
                on
                tag={
                  weight > 1
                    ? `×${weight}`
                    : mine.some((k) => same(k.address, m.address))
                      ? 'you'
                      : undefined
                }
                hint={creatorToken ? 'Tap to make this approval count more' : undefined}
                onClick={
                  creatorToken
                    ? () => setWeights({ ...weights, [m.address]: (weight % 3) + 1 })
                    : undefined
                }
              />
            )
          })}
        </div>

        {creatorToken ? (
          <div className="rule">
            <button disabled={threshold <= 1} onClick={() => setChosen(threshold - 1)}>
              −
            </button>
            <span>
              <b>{threshold}</b> of {total} must approve
            </span>
            <button disabled={threshold >= total} onClick={() => setChosen(threshold + 1)}>
              +
            </button>
          </div>
        ) : null}

        <div className="dock">
          {joined ? (
            <Button onClick={() => copy(link, say, 'Invite link')}>Copy invite link</Button>
          ) : (
            <Button tone="go" disabled={Boolean(busy)} onClick={() => setJoining(true)}>
              Join this pot
            </Button>
          )}
          {creatorToken ? (
            <Button tone="go" disabled={Boolean(busy)} onClick={seal}>
              Close the lobby
            </Button>
          ) : null}
        </div>
      </Foot>

      {joining ? (
        <JoinSheet
          title={`Join ${pot.name}`}
          action="Join"
          busy={busy}
          onClose={() => setJoining(false)}
          onJoin={join}
        />
      ) : null}
    </Page>
  )
}

function Open({ pot, busy, run, say, go }: Props) {
  const mine = held(pot)
  const me = mine.find((k) => k.self)
  const active = pot.members.filter((m) => m.status === 'active')
  const pending = pot.members.filter((m) => m.status === 'pending')
  const voters = mine.filter((k) => k.status === 'active')
  const proposer = voters.find((k) => k.self) ?? voters[0]

  const [sheet, setSheet] = useState<'pay' | 'more' | 'join' | null>(null)
  const [tab, setTab] = useState<'activity' | 'members'>('activity')
  const [amount, setAmount] = useState('')
  const [to, setTo] = useState('')
  const [memo, setMemo] = useState('')
  const [picked, setPicked] = useState<string | null>(null)

  const open = useMemo(
    () =>
      pot.proposals.filter((p) => p.status === 'open').sort((a, b) => a.createdAt - b.createdAt),
    [pot.proposals],
  )

  // Keep a proposal on screen for a moment after it lands.
  const [landed, setLanded] = useState<string | null>(null)
  const wasOpen = useRef(new Set<string>())
  useEffect(() => {
    const done = pot.proposals.find((p) => p.status === 'sent' && wasOpen.current.has(p.id))
    wasOpen.current = new Set(open.map((p) => p.id))
    if (!done) return
    setLanded(done.id)
    const paid = done.kind === 'pay' ? Number((done.detail as PayDetail).amount) : 0
    withDirector((director) => director.land(paid))
  }, [pot.proposals, open])
  useEffect(() => {
    if (!landed) return
    const timer = setTimeout(() => setLanded(null), 7000)
    return () => clearTimeout(timer)
  }, [landed])
  const shown = pot.proposals.find((p) => p.id === landed)
  const focus = open.find((p) => p.id === picked) ?? open[0]

  const who = (address: string) => pot.members.find((m) => same(m.address, address))?.name
  const ready = /^\d{1,9}(\.\d{1,6})?$/.test(amount) && Number(amount) > 0 && isAddress(to)

  const propose = (body: Record<string, unknown>) =>
    run('Preparing…', async () => {
      const next = await api(`/pots/${pot.id}/proposals`, { ...body, by: proposer!.address })
      setSheet(null)
      return next
    })

  const pay = () =>
    propose({ kind: 'pay', to, amount, memo }).then(() => {
      setAmount('')
      setTo('')
      setMemo('')
    })

  const approve = (proposal: Proposal, key: HeldKey) =>
    run(key.self ? 'Waiting for your key…' : `Knocking as ${key.name}…`, async () => {
      const signature = await sign(pot, proposal, key)
      return api(`/proposals/${proposal.id}/approvals`, { address: key.address, signature })
    })

  const fund = () => run('Adding test money…', () => api(`/pots/${pot.id}/fund`, {}))

  const ask = (key: HeldKey) => {
    setSheet(null)
    run('Asking to join…', () => api(`/pots/${pot.id}/members`, asMember(key)))
  }

  const title = (p: Proposal) =>
    p.kind === 'pay'
      ? `$${usd(String(Math.round(Number((p.detail as PayDetail).amount) * 1e6)))} to ${who((p.detail as PayDetail).to) ?? short((p.detail as PayDetail).to)}`
      : (p.detail as ConfigDetail).summary

  const weightOf = (p: Proposal) =>
    p.approvals.reduce((sum, a) => sum + (active.find((m) => same(m.address, a))?.weight ?? 0), 0)

  const approved = (p: Proposal | undefined, address: string) =>
    Boolean(p?.approvals.some((a) => same(a, address)))
  const myTurn = Boolean(focus && me && me.status === 'active' && !approved(focus, me.address))

  // A knock on the pot is this member's approval of the proposal on screen.
  const knock = useRef<() => void>(() => {})
  knock.current = () => {
    if (focus && me && myTurn && !busy) approve(focus, me)
  }
  useEffect(() => {
    setKnock(myTurn ? () => knock.current() : null)
    return () => setKnock(null)
  }, [myTurn])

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

  const turn = (member: Member) => {
    const key = voters.find((k) => same(k.address, member.address))
    if (!focus || !key || busy || approved(focus, member.address)) return
    return () => approve(focus, key)
  }

  const card = shown ?? focus

  return (
    <Page
      onHome={() => go('/')}
      side={
        <button className="quiet" onClick={() => setSheet('more')}>
          activity{open.length + pending.length ? ` · ${open.length + pending.length}` : ''}
        </button>
      }
    >
      <Head>
        <p className="label">
          {pot.name} · {rule(pot)} approve
        </p>
        <h1 className="balance" data-dim={pot.balance == null}>
          <small>$</small>
          {usd(pot.balance)}
        </h1>
      </Head>

      <Foot>
        {card ? (
          <div className="ask" data-sent={card === shown}>
            <p className="ask-title">
              {card.kind === 'pay' ? 'Pay ' : ''}
              {title(card)}
            </p>
            <p className="ask-meta">
              {card.kind === 'pay' && (card.detail as PayDetail).memo
                ? `${(card.detail as PayDetail).memo} · `
                : ''}
              asked by {who(card.by) ?? short(card.by)}
              {open.length > 1 && card !== shown
                ? ` · ${open.indexOf(card) + 1} of ${open.length}`
                : ''}
            </p>
            <p className="ask-state">
              {card === shown
                ? 'Sent. The pot mends itself with gold.'
                : (busy ??
                  (myTurn
                    ? 'Knock on the pot to approve.'
                    : `${weightOf(card)} of ${pot.threshold} approved. Waiting for the others.`))}
            </p>
            {card !== shown ? (
              <div className="ask-acts">
                {myTurn ? (
                  <button className="chip chip-go" disabled={Boolean(busy)} onClick={knock.current}>
                    Approve
                  </button>
                ) : null}
                {open.length > 1 ? (
                  <button
                    className="chip"
                    onClick={() => setPicked(open[(open.indexOf(card) + 1) % open.length]!.id)}
                  >
                    next
                  </button>
                ) : null}
                {proposer && same(card.by, proposer.address) ? (
                  <button
                    className="chip"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      run('Cancelling…', () =>
                        api(`/proposals/${card.id}/cancel`, { by: proposer.address }),
                      )
                    }
                  >
                    cancel
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : (
          <p className="hint">
            {busy ??
              (pot.balance === '0'
                ? 'The pot is empty. Drop some test money in.'
                : pot.demo
                  ? 'Ask for a payment, then tap Bea or Caio to approve as them.'
                  : proposer
                    ? 'Nothing waiting. Ask for a payment when you need one.'
                    : mine.length
                      ? 'You asked to join. The members have to let you in.'
                      : 'You are watching this pot.')}
          </p>
        )}

        <div className="crew" data-many={active.length > 7}>
          {active.map((m) => {
            const key = mine.find((k) => same(k.address, m.address))
            const act = turn(m)
            return (
              <Face
                key={m.address}
                name={m.name}
                on={approved(card, m.address)}
                tag={m.weight > 1 ? `×${m.weight}` : key?.self ? 'you' : undefined}
                hint={act ? `Approve as ${m.name}` : undefined}
                onClick={act}
              />
            )
          })}
        </div>

        <div className="dock">
          {proposer ? (
            <>
              <Button disabled={Boolean(busy)} onClick={fund}>
                Add money
              </Button>
              <Button tone="go" onClick={() => setSheet('pay')}>
                Pay someone
              </Button>
            </>
          ) : mine.length ? null : (
            <Button tone="go" disabled={Boolean(busy)} onClick={() => setSheet('join')}>
              Ask to join
            </Button>
          )}
        </div>
      </Foot>

      {sheet === 'pay' ? (
        <Sheet title="Pay someone" onClose={() => setSheet(null)}>
          <label className="amount">
            <span>$</span>
            <input
              autoFocus
              inputMode="decimal"
              value={amount}
              placeholder="0"
              onChange={(e) => setAmount(e.target.value.replace(',', '.').replace(/[^\d.]/g, ''))}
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
          <Field
            label="To"
            value={to}
            placeholder="or paste an address, 0x…"
            spellCheck={false}
            onChange={(e) => setTo(e.target.value.trim())}
          />
          <Field
            label="For"
            value={memo}
            maxLength={60}
            placeholder="dinner"
            onChange={(e) => setMemo(e.target.value)}
          />
          <p className="fine">Nothing moves until {rule(pot)} approve.</p>
          <Button tone="go" disabled={!ready || Boolean(busy)} onClick={pay}>
            {busy ?? 'Ask the group'}
          </Button>
        </Sheet>
      ) : null}

      {sheet === 'join' ? (
        <JoinSheet
          title={`Join ${pot.name}`}
          action="Ask to join"
          busy={busy}
          onClose={() => setSheet(null)}
          onJoin={ask}
        />
      ) : null}

      {sheet === 'more' ? (
        <Sheet title={pot.name} onClose={() => setSheet(null)}>
          <Tabs
            value={tab}
            onChange={setTab}
            options={[
              { id: 'activity', label: 'Activity', badge: open.length },
              { id: 'members', label: 'Members', badge: pending.length },
            ]}
          />
          {tab === 'activity' ? (
            pot.proposals.length ? (
              <ul className="tickets">
                {pot.proposals.map((p) => (
                  <li
                    key={p.id}
                    className="ticket"
                    data-status={p.status}
                    onClick={() => {
                      if (p.status !== 'open') return
                      setPicked(p.id)
                      setSheet(null)
                    }}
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
                        <span>
                          {weightOf(p)} of {pot.threshold} approved
                        </span>
                      ) : p.status === 'sent' ? (
                        <>
                          <span className="stamp">SENT</span>
                          {p.txHash ? (
                            <a href={`${explorer}/tx/${p.txHash}`} target="_blank" rel="noreferrer">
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
                ))}
              </ul>
            ) : (
              <p className="fine">Nothing yet. Payments and rule changes will show here.</p>
            )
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
                          let in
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
              <div className="dock dock-sheet">
                <Button onClick={() => copy(location.href, say, 'Invite link')}>
                  Copy invite link
                </Button>
              </div>
              <p className="fine">
                The pot's address is{' '}
                <a href={`${explorer}/address/${pot.address}`} target="_blank" rel="noreferrer">
                  {short(pot.address!)}
                </a>
                . It stays the same when members change.{' '}
                <button className="quiet" onClick={() => copy(pot.address!, say, 'Address')}>
                  copy
                </button>
              </p>
            </>
          )}
        </Sheet>
      ) : null}
    </Page>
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
          ask the group
        </button>
      ) : null}
    </div>
  )
}
