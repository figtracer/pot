// One pot: its lobby while friends join, then the pot itself. The panel
// says what the pot holds and what to do next; the 3D pot shows it.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isAddress } from 'viem'
import { currencies, currencyOf, type Glaze } from '../../shared/money'
import type { ConfigDetail, Member, PayDetail, Pot, Proposal } from '../../shared/types'
import { api, dollars, explorer, known, remember, short, usd } from './api'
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
import { Action, Button, Face, Field, Page, Section, Sheet, Swatches, Switcher } from './ui'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const ago = (at: number) => {
  const seconds = Math.max(1, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return 'just now'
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
          remember({ id: next.id, name: next.name, color: next.color })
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

  // The 3D pot wears this pot's colour.
  const color = pot?.color
  useEffect(() => {
    if (color) withDirector((director) => director.setGlaze(color))
  }, [color])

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
        <Switcher current={id} go={go} />
        <div className="intro">
          <h1 className="title">{missing ? 'No such pot' : 'Opening the pot…'}</h1>
          {missing ? <p className="lede">The link may be wrong, or the pot is gone.</p> : null}
        </div>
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

/** One step of a short list of things to do. */
function Step({
  n,
  done,
  title,
  children,
}: {
  n: number
  done: boolean
  title: string
  children?: React.ReactNode
}) {
  return (
    <li className="step" data-done={done}>
      <b>{done ? '✓' : n}</b>
      <div>
        <strong>{title}</strong>
        {children}
      </div>
    </li>
  )
}

function Lobby({ pot, busy, run, say, go }: Props) {
  const mine = held(pot)
  const me = mine[0]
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
        director.setBalances(null)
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
    run('Starting the pot…', () =>
      api(`/pots/${pot.id}/seal`, { threshold, weights, creatorToken }),
    )

  const paint = (color: Glaze) =>
    run('Repainting…', () => api(`/pots/${pot.id}/color`, { color, by: me!.address }))

  return (
    <Page onHome={() => go('/')} color={pot.color}>
      <Switcher current={pot.id} go={go} />

      <div className="intro">
        <p className="eyebrow">Setting up</p>
        <h1 className="title">{pot.name}</h1>
        <p className="lede">
          {creatorToken
            ? 'Get your friends in, pick the rule, then start the pot.'
            : joined
              ? 'You are in. The pot starts when its opener is ready.'
              : 'You were invited to share this pot.'}
        </p>
      </div>

      {!joined ? (
        <Button tone="go" disabled={Boolean(busy)} onClick={() => setJoining(true)}>
          {busy ?? 'Join this pot'}
        </Button>
      ) : null}

      <ol className="steps steps-do">
        <Step n={1} done={pot.members.length > 1} title="Invite your friends">
          <p>Send them this page's link. They join with Face ID or Touch ID.</p>
          <button className="chip" onClick={() => copy(link, say, 'Invite link')}>
            Copy invite link
          </button>
        </Step>
        <Step n={2} done={false} title={`${pot.members.length} in so far`}>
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
          {creatorToken ? <p>Tap someone to make their approval count double or triple.</p> : null}
        </Step>
        {creatorToken ? (
          <>
            <Step n={3} done={false} title="How many must approve a payment?">
              <div className="rule">
                <button disabled={threshold <= 1} onClick={() => setChosen(threshold - 1)}>
                  −
                </button>
                <span>
                  <b>{threshold}</b> of {total}
                </span>
                <button disabled={threshold >= total} onClick={() => setChosen(threshold + 1)}>
                  +
                </button>
              </div>
            </Step>
            <Step n={4} done={false} title="Pick a colour">
              <Swatches value={pot.color} onPick={paint} />
            </Step>
          </>
        ) : null}
      </ol>

      {creatorToken ? (
        <Button tone="go" disabled={Boolean(busy)} onClick={seal}>
          {busy ?? 'Start the pot'}
        </Button>
      ) : null}
      <p className="fine">
        The pot gets its address when it starts. Friends can still join later, if the members
        approve.
      </p>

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

  const [sheet, setSheet] = useState<'pay' | 'add' | 'members' | 'join' | null>(null)
  const [amount, setAmount] = useState('')
  const [to, setTo] = useState('')
  const [memo, setMemo] = useState('')
  const [token, setToken] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)

  const open = useMemo(
    () =>
      pot.proposals.filter((p) => p.status === 'open').sort((a, b) => a.createdAt - b.createdAt),
    [pot.proposals],
  )
  const past = pot.proposals.filter((p) => p.status !== 'open')
  const sent = past.filter((p) => p.status === 'sent').length

  // When a proposal lands, the 3D pot breaks and pays.
  const [landed, setLanded] = useState<string | null>(null)
  const wasOpen = useRef(new Set<string>())
  useEffect(() => {
    const done = pot.proposals.find((p) => p.status === 'sent' && wasOpen.current.has(p.id))
    wasOpen.current = new Set(open.map((p) => p.id))
    if (!done) return
    setLanded(done.id)
    const detail = done.detail as PayDetail
    const paid = done.kind === 'pay' ? Number(detail.amount) : 0
    const kind = currencies.indexOf(currencyOf(detail.token))
    withDirector((director) => director.land(paid, kind))
  }, [pot.proposals, open])
  useEffect(() => {
    if (!landed) return
    const timer = setTimeout(() => setLanded(null), 7000)
    return () => clearTimeout(timer)
  }, [landed])

  const focus = open.find((p) => p.id === picked) ?? open[0]
  const who = (address: string) => pot.members.find((m) => same(m.address, address))?.name
  const paying = currencyOf(token ?? pot.balances[0]?.token)
  const ready = /^\d{1,9}(\.\d{1,6})?$/.test(amount) && Number(amount) > 0 && isAddress(to)

  const propose = (body: Record<string, unknown>) =>
    run('Asking the group…', async () => {
      const next = await api(`/pots/${pot.id}/proposals`, { ...body, by: proposer!.address })
      setSheet(null)
      return next
    })

  const pay = () =>
    propose({ kind: 'pay', to, amount, memo, token: paying.token }).then(() => {
      setAmount('')
      setTo('')
      setMemo('')
    })

  const approve = (proposal: Proposal, key: HeldKey) =>
    run(key.self ? 'Waiting for your key…' : `Approving as ${key.name}…`, async () => {
      const signature = await sign(pot, proposal, key)
      return api(`/proposals/${proposal.id}/approvals`, { address: key.address, signature })
    })

  const fund = () =>
    run('Adding test money…', async () => {
      const next = await api(`/pots/${pot.id}/fund`, {})
      setSheet(null)
      return next
    })

  const ask = (key: HeldKey) => {
    setSheet(null)
    run('Asking to join…', () => api(`/pots/${pot.id}/members`, asMember(key)))
  }

  const paint = (color: Glaze) =>
    run('Repainting…', () => api(`/pots/${pot.id}/color`, { color, by: proposer!.address }))

  const title = (p: Proposal) => {
    if (p.kind !== 'pay') return (p.detail as ConfigDetail).summary
    const detail = p.detail as PayDetail
    const sum = usd(String(Math.round(Number(detail.amount) * 1e6)))
    return `Pay $${sum} to ${who(detail.to) ?? short(detail.to)}`
  }

  const weightOf = (p: Proposal) =>
    p.approvals.reduce((sum, a) => sum + (active.find((m) => same(m.address, a))?.weight ?? 0), 0)

  const approved = (p: Proposal | undefined, address: string) =>
    Boolean(p?.approvals.some((a) => same(a, address)))
  const myTurn = Boolean(focus && me && me.status === 'active' && !approved(focus, me.address))

  // A knock on the 3D pot is this member's approval of the first request.
  const knock = useRef<() => void>(() => {})
  knock.current = () => {
    if (focus && me && myTurn && !busy) approve(focus, me)
  }
  useEffect(() => {
    setKnock(myTurn ? () => knock.current() : null)
    return () => setKnock(null)
  }, [myTurn])

  // The 3D pot follows the pot's state: coins for each currency, cracks for
  // the approvals so far, one gold seam for each proposal that has landed.
  const amounts = currencies.map((c) => {
    const entry = pot.balances.find((b) => same(b.token, c.token))
    return entry ? dollars(entry.amount) : 0
  })
  const amountsKey = pot.balance == null ? 'unknown' : amounts.join(',')
  const progress = focus ? weightOf(focus) / pot.threshold : 0
  const first = useRef(true)
  useEffect(() => {
    if (pot.balance == null) return
    const instant = first.current
    first.current = false
    withDirector((director) => director.setBalances(amounts, instant))
    // `amountsKey` stands for `amounts`, which is a new array on every render.
  }, [amountsKey])
  useEffect(() => {
    if (!landed) withDirector((director) => director.setProgress(progress))
  }, [progress, landed])
  useEffect(() => {
    withDirector((director) => director.setRepairs(sent))
    // Only at first sight of the pot: later repairs are shown as they happen.
  }, [pot.id])

  const empty = pot.balance === '0'
  const subtitle = `${rule(pot)} must approve · ${active.length} ${active.length === 1 ? 'member' : 'members'}`

  return (
    <Page onHome={() => go('/')} color={pot.color}>
      <Switcher current={pot.id} go={go} />

      <div className="intro">
        <h1 className="title">{pot.name}</h1>
        <p className="lede">{busy ?? subtitle}</p>
        <p className="balance" data-dim={pot.balance == null}>
          <small>$</small>
          {usd(pot.balance)}
        </p>
        {pot.balances.length > 1 ? (
          <ul className="held">
            {pot.balances.map((b) => (
              <li key={b.token}>
                <i style={{ background: currencyOf(b.token).color }} />
                {usd(b.amount)} <span>{currencyOf(b.token).symbol}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {proposer ? (
        <div className="actions">
          <Action sign="add" label="Add money" onClick={() => setSheet('add')} />
          <Action sign="pay" label="Pay" disabled={empty} onClick={() => setSheet('pay')} />
          <Action
            sign="invite"
            label="Invite"
            onClick={() => copy(location.href, say, 'Invite link')}
          />
          <Action
            sign="members"
            label={pending.length ? `Members · ${pending.length}` : 'Members'}
            onClick={() => setSheet('members')}
          />
        </div>
      ) : mine.length ? (
        <p className="note">You asked to join. The members have to let you in.</p>
      ) : (
        <Button tone="go" disabled={Boolean(busy)} onClick={() => setSheet('join')}>
          Ask to join this pot
        </Button>
      )}

      {proposer && !sent ? (
        <Section title="Getting started">
          <ol className="steps steps-do">
            <Step n={1} done={!empty} title="Put money in">
              {empty ? (
                <button className="chip chip-go" disabled={Boolean(busy)} onClick={fund}>
                  Get test money
                </button>
              ) : null}
            </Step>
            <Step n={2} done={pot.proposals.length > 0} title="Ask the group to pay someone">
              {!empty && !pot.proposals.length ? (
                <button className="chip chip-go" onClick={() => setSheet('pay')}>
                  Pay someone
                </button>
              ) : null}
            </Step>
            <Step n={3} done={false} title={`Get ${rule(pot)} to approve`}>
              {open.length ? (
                <p>
                  Press Approve below, or knock on the pot.
                  {pot.demo ? ' Then approve as Bea or Caio: their keys are in this browser.' : ''}
                </p>
              ) : null}
            </Step>
          </ol>
        </Section>
      ) : null}

      {open.length ? (
        <Section title="Waiting for approval" count={open.length}>
          <ul className="requests">
            {open.map((p) => {
              const detail = p.detail as PayDetail
              const left = voters.filter((k) => !approved(p, k.address))
              return (
                <li key={p.id} className="request" data-focus={p === focus}>
                  <p className="request-title">{title(p)}</p>
                  <p className="request-meta">
                    {p.kind === 'pay' ? `${currencyOf(detail.token).symbol} · ` : ''}
                    {p.kind === 'pay' && detail.memo ? `${detail.memo} · ` : ''}
                    asked by {who(p.by) ?? short(p.by)} · {ago(p.createdAt)}
                  </p>
                  <div className="crew crew-small">
                    {active.map((m) => (
                      <Face key={m.address} name={m.name} on={approved(p, m.address)} />
                    ))}
                    <span className="crew-count">
                      {weightOf(p)} of {pot.threshold}
                    </span>
                  </div>
                  <div className="request-acts">
                    {left.map((k) => (
                      <button
                        key={k.address}
                        className={`chip ${k.self ? 'chip-go' : ''}`}
                        disabled={Boolean(busy)}
                        onClick={() => approve(p, k)}
                      >
                        {k.self ? 'Approve' : `Approve as ${k.name}`}
                      </button>
                    ))}
                    {!left.length ? (
                      <span className="request-wait">Waiting for the others.</span>
                    ) : null}
                    {proposer && same(p.by, proposer.address) ? (
                      <button
                        className="quiet"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          run('Cancelling…', () =>
                            api(`/proposals/${p.id}/cancel`, { by: proposer.address }),
                          )
                        }
                      >
                        cancel
                      </button>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        </Section>
      ) : null}

      {past.length ? (
        <Section title="Activity">
          <ul className="list">
            {past.map((p) => (
              <li key={p.id} className="item" data-status={p.status}>
                <span className="item-main">
                  {title(p)}
                  <em>
                    {p.status === 'sent'
                      ? `sent · ${ago(p.createdAt)}`
                      : p.status === 'void'
                        ? 'cancelled'
                        : `failed · ${p.error ?? ''}`}
                  </em>
                </span>
                {p.txHash ? (
                  <a
                    className="item-side"
                    href={`${explorer}/tx/${p.txHash}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    receipt ↗
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {sheet === 'add' ? (
        <Sheet title="Add money" onClose={() => setSheet(null)}>
          <p className="fine">
            Send any supported dollar to the pot's address. It shows up here by itself.
          </p>
          <button className="address" onClick={() => copy(pot.address!, say, 'Address')}>
            <span>{pot.address}</span>
            <b>copy</b>
          </button>
          <ul className="held held-sheet">
            {currencies.map((c) => (
              <li key={c.token}>
                <i style={{ background: c.color }} />
                {c.symbol}
              </li>
            ))}
          </ul>
          <Button tone="go" disabled={Boolean(busy)} onClick={fund}>
            {busy ?? 'Get test money'}
          </Button>
          <p className="fine">This is a testnet. Test money is free and worth nothing.</p>
        </Sheet>
      ) : null}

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
          {pot.balances.length > 1 ? (
            <div className="picks">
              {pot.balances.map((b) => (
                <button
                  key={b.token}
                  data-on={same(b.token, paying.token)}
                  onClick={() => setToken(b.token)}
                >
                  <i style={{ background: currencyOf(b.token).color }} />
                  {currencyOf(b.token).symbol}
                </button>
              ))}
            </div>
          ) : null}
          <div className="labelled">
            <span>To</span>
            <div className="picks picks-left">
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
          </div>
          <Field
            label="Or"
            value={to}
            placeholder="paste an address, 0x…"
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

      {sheet === 'members' ? (
        <Sheet title="Members" onClose={() => setSheet(null)}>
          <ul className="list">
            {[...active, ...pending].map((m: Member) => {
              const key = mine.find((k) => same(k.address, m.address))
              return (
                <li key={m.address} className="item">
                  <span className="avatar">{m.name.slice(0, 1).toUpperCase()}</span>
                  <span className="item-main">
                    {m.name}
                    <em>
                      {[
                        key?.self ? 'you' : key ? 'demo friend' : '',
                        m.weight > 1 ? `counts ×${m.weight}` : '',
                        m.status === 'pending' ? 'asked to join' : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </em>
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
          <p className="fine">Adding or removing someone needs {rule(pot)} to approve.</p>
          {proposer ? <Threshold pot={pot} busy={busy} propose={propose} /> : null}
          {proposer ? (
            <div className="labelled">
              <span>Colour</span>
              <Swatches value={pot.color} onPick={paint} />
            </div>
          ) : null}
          <Button onClick={() => copy(location.href, say, 'Invite link')}>Copy invite link</Button>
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
    <div className="labelled">
      <span>Approvals needed</span>
      <div className="rule">
        <button disabled={value <= 1} onClick={() => setValue(value - 1)}>
          −
        </button>
        <span>
          <b>{value}</b>
        </span>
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
    </div>
  )
}
