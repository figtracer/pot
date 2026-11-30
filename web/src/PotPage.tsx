// One pot: its lobby while friends join, then the pot itself. The panel
// says what the pot holds and what to do next; the 3D pot shows it.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isAddress } from 'viem'
import { currencies, currencyOf, type Glaze } from '../../shared/money'
import type { Bounty, ConfigDetail, Member, PayDetail, Pot, Proposal } from '../../shared/types'
import { api, dollars, forget, known, remember, short, usd } from './api'
import {
  asMember,
  createLocal,
  createPasskey,
  dropFriends,
  held,
  type Key as HeldKey,
  passkeysWork,
  self,
  sign,
} from './keys'
import type { Shell } from './main'
import { Account, Caption, Receipt, Signers, weightOf as signedWeight } from './multisig'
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
        .catch((error: { status?: number }) => {
          // A pot that its creator deleted leaves the page and this browser's list.
          if (error.status === 404) {
            forget(id)
            setMissing(true)
            return setPot(null)
          }
          setPot((current) => (current ? current : (setMissing(true), null)))
        }),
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

/**
 * Hands a link to the phone's share sheet, so it can go to any chat. Where
 * there is no share sheet, as on most desktops, the link is copied.
 */
function share(url: string, text: string, say: Shell['say']) {
  if (navigator.share) navigator.share({ text, url }).catch(() => {})
  else copy(url, say, 'Link')
}

/** A link that opens WhatsApp with the message ready to send to a chat. */
const whatsapp = (url: string, text: string) =>
  `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`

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
  const [leaving, setLeaving] = useState(false)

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
          <button className="chip" onClick={() => share(link, `Join our pot “${pot.name}”`, say)}>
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
      <button className="quiet" onClick={() => setLeaving(true)}>
        {creatorToken ? 'delete pot' : 'remove from my list'}
      </button>

      {leaving ? (
        <DeleteSheet pot={pot} go={go} say={say} onClose={() => setLeaving(false)} />
      ) : null}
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

/**
 * Asks before a pot goes. The browser that opened the pot deletes it for
 * every member. Another browser only takes it off its own list.
 */
function DeleteSheet({
  pot,
  go,
  say,
  onClose,
}: Pick<Props, 'pot' | 'go' | 'say'> & { onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const creatorToken = known().find((p) => p.id === pot.id)?.creatorToken
  const funded = pot.balance != null && BigInt(pot.balance) > 0n

  const remove = async () => {
    setBusy(true)
    try {
      if (creatorToken) {
        await api(`/pots/${pot.id}/delete`, { creatorToken })
        dropFriends(pot)
      }
      forget(pot.id)
      go('/')
      say(creatorToken ? 'The pot is deleted.' : 'The pot is off your list.')
    } catch (error) {
      say(error)
      setBusy(false)
    }
  }

  return (
    <Sheet title={creatorToken ? 'Delete this pot?' : 'Remove this pot?'} onClose={onClose}>
      {creatorToken ? (
        <p className="fine">
          “{pot.name}” goes away for every member, and this cannot be undone.
          {pot.address
            ? funded
              ? ` Its account stays on Tempo with the $${usd(pot.balance)} in it, and the app can no longer move that money.`
              : ' Its account stays on Tempo.'
            : ''}
        </p>
      ) : (
        <p className="fine">
          “{pot.name}” leaves the list on this device. It stays for the other members, and its link
          still opens it.
        </p>
      )}
      <Button tone="go" disabled={busy} onClick={remove}>
        {busy ? 'Deleting…' : creatorToken ? 'Delete the pot' : 'Remove it'}
      </Button>
      <Button disabled={busy} onClick={onClose}>
        Keep it
      </Button>
    </Sheet>
  )
}

function Open({ pot, busy, run, say, go }: Props) {
  const mine = held(pot)
  const me = mine.find((k) => k.self)
  const active = pot.members.filter((m) => m.status === 'active')
  const pending = pot.members.filter((m) => m.status === 'pending')
  const voters = mine.filter((k) => k.status === 'active')
  const proposer = voters.find((k) => k.self) ?? voters[0]
  const creatorToken = known().find((p) => p.id === pot.id)?.creatorToken

  const [sheet, setSheet] = useState<
    'pay' | 'add' | 'members' | 'join' | 'bounty' | 'claim' | 'delete' | null
  >(null)
  const [amount, setAmount] = useState('')
  const [to, setTo] = useState('')
  const [memo, setMemo] = useState('')
  const [token, setToken] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  // The forms of a bounty pot: a new bounty, and a claim on one.
  const [task, setTask] = useState({ title: '', link: '' })
  const [claiming, setClaiming] = useState<Bounty | null>(null)
  const [answer, setAnswer] = useState({ name: self()?.name ?? '', address: '', link: '' })

  const open = useMemo(
    () =>
      pot.proposals.filter((p) => p.status === 'open').sort((a, b) => a.createdAt - b.createdAt),
    [pot.proposals],
  )
  const past = pot.proposals.filter((p) => p.status !== 'open')
  const sent = past.filter((p) => p.status === 'sent').length

  // When a proposal lands, the 3D pot breaks and pays.
  const [landed, setLanded] = useState<string | null>(null)
  // The landed proposal whose transaction is open in the activity list.
  const [shown, setShown] = useState<string | null>(null)
  const wasOpen = useRef(new Set<string>())
  useEffect(() => {
    const done = pot.proposals.find((p) => p.status === 'sent' && wasOpen.current.has(p.id))
    wasOpen.current = new Set(open.map((p) => p.id))
    if (!done) return
    setLanded(done.id)
    setShown(done.id)
    const detail = done.detail as PayDetail
    const paid = done.kind === 'pay' ? Number(detail.amount) : 0
    // An old payment in a currency the app no longer lists spends the default coins.
    const kind = Math.max(0, currencies.indexOf(currencyOf(detail.token)))
    withDirector((director) => director.land(paid, kind))
  }, [pot.proposals, open])
  useEffect(() => {
    if (!landed) return
    const timer = setTimeout(() => setLanded(null), 7000)
    return () => clearTimeout(timer)
  }, [landed])

  const focus = open.find((p) => p.id === picked) ?? open[0]

  // The Approve button in the chat opens the pot on one request.
  const linked = useRef(new URLSearchParams(location.search).get('request'))
  useEffect(() => {
    const id = linked.current
    if (!id || !open.some((p) => p.id === id)) return
    linked.current = null
    setPicked(id)
    document.getElementById(`request-${id}`)?.scrollIntoView({ block: 'center' })
  }, [open])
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

  const isBounty = pot.kind === 'bounty'
  const board = pot.bounties.filter((b) => b.status === 'open' || b.status === 'paying')

  const post = () =>
    run('Posting…', async () => {
      const next = await api(`/pots/${pot.id}/bounties`, {
        ...task,
        amount,
        token: paying.token,
        by: proposer!.address,
      })
      setSheet(null)
      setTask({ title: '', link: '' })
      setAmount('')
      return next
    })

  const claim = () =>
    run('Sending your claim…', async () => {
      const next = await api(`/bounties/${claiming!.id}/claims`, answer)
      setSheet(null)
      say('Claim sent. The maintainers will see it.')
      return next
    })

  const title = (p: Proposal) => {
    if (p.kind !== 'pay') return (p.detail as ConfigDetail).summary
    const detail = p.detail as PayDetail
    const sum = usd(String(Math.round(Number(detail.amount) * 1e6)))
    return `Pay $${sum} to ${who(detail.to) ?? short(detail.to)}`
  }

  /** The link that opens the pot on one request, with its own preview in a chat. */
  const requestLink = (p: Proposal) => `${location.origin}/p/${pot.id}?request=${p.id}`

  const weightOf = (p: Proposal) => signedWeight(pot, p)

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
  // the approvals so far, one mend line for each proposal that has landed.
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
  const subtitle = isBounty
    ? 'Bounties, paid when the maintainers sign'
    : 'Shared money that moves when enough of you sign'

  return (
    <Page
      onHome={() => go('/')}
      color={pot.color}
      stage={
        <Caption
          pot={pot}
          proposal={focus}
          doing={focus ? title(focus).replace(/^./, (first) => first.toLowerCase()) : undefined}
          sent={pot.proposals.find((p) => p.id === landed)}
        />
      }
    >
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

      <Account
        pot={pot}
        onOpen={() => setSheet('members')}
        onCopy={() => copy(pot.address!, say, 'Address')}
      />

      {proposer ? (
        <div className="actions">
          <Action sign="add" label="Add money" onClick={() => setSheet('add')} />
          {isBounty ? (
            <Action sign="bounty" label="Post bounty" onClick={() => setSheet('bounty')} />
          ) : (
            <Action sign="pay" label="Pay" disabled={empty} onClick={() => setSheet('pay')} />
          )}
          <Action
            sign="invite"
            label="Invite"
            onClick={() =>
              share(`${location.origin}/p/${pot.id}`, `Join our pot “${pot.name}”`, say)
            }
          />
          <Action
            sign="members"
            label={pending.length ? `Members · ${pending.length}` : 'Members'}
            onClick={() => setSheet('members')}
          />
        </div>
      ) : mine.length ? (
        <p className="note">You asked to join. The members have to let you in.</p>
      ) : isBounty ? (
        <>
          <p className="note">
            This pot pays for work. Claim a bounty below with a link to what you did, and the
            maintainers approve the payout.
          </p>
          <div className="pair">
            <Button onClick={() => setSheet('add')}>Fund this pot</Button>
            <Button disabled={Boolean(busy)} onClick={() => setSheet('join')}>
              Join the pot
            </Button>
          </div>
        </>
      ) : (
        <Button tone="go" disabled={Boolean(busy)} onClick={() => setSheet('join')}>
          Ask to join this pot
        </Button>
      )}

      {open.length ? (
        <Section title="Waiting for signatures" count={open.length}>
          <ul className="requests">
            {open.map((p) => {
              const detail = p.detail as PayDetail
              return (
                <li key={p.id} id={`request-${p.id}`} className="request" data-focus={p === focus}>
                  <p className="request-title">{title(p)}</p>
                  <p className="request-meta">
                    {p.kind === 'pay' ? `${currencyOf(detail.token).symbol} · ` : ''}
                    {p.kind === 'pay' && detail.memo ? `${detail.memo} · ` : ''}
                    asked by{' '}
                    {detail.asker
                      ? `${detail.asker} in the chat`
                      : (who(p.by) ?? short(p.by))} · {ago(p.createdAt)}
                  </p>
                  <Signers
                    pot={pot}
                    proposal={p}
                    keys={voters}
                    busy={Boolean(busy)}
                    onApprove={(key) => approve(p, key)}
                  />
                  <div className="request-acts">
                    <button
                      className="chip"
                      onClick={() => share(requestLink(p), `Approve: ${title(p)}`, say)}
                    >
                      Share
                    </button>
                    <a
                      className="chip"
                      href={whatsapp(requestLink(p), `Approve: ${title(p)}`)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      WhatsApp
                    </a>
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
            {isBounty ? (
              <>
                <Step n={2} done={pot.bounties.length > 0} title="Post a bounty">
                  {!pot.bounties.length ? (
                    <button className="chip chip-go" onClick={() => setSheet('bounty')}>
                      Post a bounty
                    </button>
                  ) : null}
                </Step>
                <Step
                  n={3}
                  done={pot.bounties.some((b) => b.claims.length > 0)}
                  title="Share this page so people can claim it"
                >
                  {pot.bounties.length ? (
                    <button
                      className="chip"
                      onClick={() => copy(location.href, say, 'Link to this pot')}
                    >
                      Copy link
                    </button>
                  ) : null}
                </Step>
              </>
            ) : (
              <Step n={2} done={pot.proposals.length > 0} title="Ask the group to pay someone">
                {!empty && !pot.proposals.length ? (
                  <button className="chip chip-go" onClick={() => setSheet('pay')}>
                    Pay someone
                  </button>
                ) : null}
              </Step>
            )}
            <Step n={isBounty ? 4 : 3} done={false} title={`Get ${rule(pot)} to approve`}>
              {open.length ? (
                <p>
                  Press Approve above, or knock on the pot.
                  {pot.demo ? ' Then approve as Bea or Caio: their keys are in this browser.' : ''}
                </p>
              ) : null}
            </Step>
          </ol>
        </Section>
      ) : null}

      {isBounty ? (
        <Section title="Bounties" count={board.length}>
          {board.length ? (
            <ul className="requests">
              {board.map((b) => (
                <li key={b.id} className="request">
                  <p className="request-title">
                    {b.title}
                    {b.link ? (
                      <a className="out" href={b.link} target="_blank" rel="noreferrer">
                        ↗
                      </a>
                    ) : null}
                  </p>
                  <p className="request-meta">
                    ${usd(String(Math.round(Number(b.amount) * 1e6)))} {currencyOf(b.token).symbol}{' '}
                    · posted by {who(b.by) ?? short(b.by)} · {ago(b.createdAt)}
                  </p>
                  {b.claims.length ? (
                    <ul className="list claims">
                      {b.claims.map((c) => (
                        <li key={c.id} className="item">
                          <span className="item-main">
                            {c.name}
                            <em>{short(c.address)}</em>
                          </span>
                          <a className="item-side" href={c.link} target="_blank" rel="noreferrer">
                            work ↗
                          </a>
                          {b.claimId === c.id ? (
                            <span className="item-side">paying</span>
                          ) : proposer && b.status === 'open' ? (
                            <button
                              className="chip chip-go"
                              disabled={Boolean(busy)}
                              onClick={() => propose({ kind: 'pay', bounty: b.id, claim: c.id })}
                            >
                              Pay
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="request-wait">No claims yet.</p>
                  )}
                  <div className="request-acts">
                    {b.status === 'paying' ? (
                      <span className="request-wait">The payout waits for approval below.</span>
                    ) : !proposer ? (
                      <button
                        className="chip chip-go"
                        onClick={() => {
                          setClaiming(b)
                          setSheet('claim')
                        }}
                      >
                        Claim this bounty
                      </button>
                    ) : null}
                    {proposer && b.status === 'open' ? (
                      <button
                        className="quiet"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          run('Closing…', () =>
                            api(`/bounties/${b.id}/close`, { by: proposer.address }),
                          )
                        }
                      >
                        close
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="fine">
              {proposer ? 'No open bounties. Post one.' : 'No open bounties right now.'}
            </p>
          )}
        </Section>
      ) : null}

      {past.length ? (
        <Section title="Activity">
          <ul className="list">
            {past.map((p) => (
              <li key={p.id} className="item item-wrap" data-status={p.status}>
                <span className="item-main">
                  {title(p)}
                  <em>
                    {p.kind === 'pay' && (p.detail as PayDetail).memo
                      ? `${(p.detail as PayDetail).memo} · `
                      : ''}
                    {p.status === 'sent'
                      ? `signed by ${p.approvals.map((a) => who(a) ?? short(a)).join(' + ')} · ${ago(p.createdAt)}`
                      : p.status === 'void'
                        ? 'cancelled'
                        : `failed · ${p.error ?? ''}`}
                  </em>
                </span>
                {p.txHash ? (
                  <button
                    className="item-side"
                    aria-expanded={shown === p.id}
                    onClick={() => setShown(shown === p.id ? null : p.id)}
                  >
                    {shown === p.id ? 'hide' : 'receipt'}
                  </button>
                ) : null}
                {p.txHash && shown === p.id ? <Receipt pot={pot} proposal={p} /> : null}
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

      {sheet === 'bounty' ? (
        <Sheet title="Post a bounty" onClose={() => setSheet(null)}>
          <Field
            label="Task"
            autoFocus
            value={task.title}
            maxLength={80}
            placeholder="Fix the flaky fork test"
            onChange={(e) => setTask({ ...task, title: e.target.value })}
          />
          <Field
            label="Link"
            value={task.link}
            placeholder="the issue, https://… (optional)"
            spellCheck={false}
            onChange={(e) => setTask({ ...task, link: e.target.value.trim() })}
          />
          <label className="amount">
            <span>$</span>
            <input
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
          <p className="fine">
            Posting moves no money. A payout still needs {rule(pot)} to approve.
          </p>
          <Button
            tone="go"
            disabled={!task.title.trim() || !(Number(amount) > 0) || Boolean(busy)}
            onClick={post}
          >
            {busy ?? 'Post the bounty'}
          </Button>
        </Sheet>
      ) : null}

      {sheet === 'claim' && claiming ? (
        <Sheet title="Claim this bounty" onClose={() => setSheet(null)}>
          <p className="fine">
            {claiming.title}, for ${usd(String(Math.round(Number(claiming.amount) * 1e6)))}{' '}
            {currencyOf(claiming.token).symbol}.
          </p>
          <Field
            label="You"
            autoFocus
            value={answer.name}
            maxLength={24}
            placeholder="your name"
            onChange={(e) => setAnswer({ ...answer, name: e.target.value })}
          />
          <Field
            label="Work"
            value={answer.link}
            placeholder="your pull request, https://…"
            spellCheck={false}
            onChange={(e) => setAnswer({ ...answer, link: e.target.value.trim() })}
          />
          <Field
            label="Pay"
            value={answer.address}
            placeholder="your Tempo address, 0x…"
            spellCheck={false}
            onChange={(e) => setAnswer({ ...answer, address: e.target.value.trim() })}
          />
          <p className="fine">
            The maintainers see your claim and decide. If they approve, the pot pays this address.
          </p>
          <Button
            tone="go"
            disabled={
              !answer.name.trim() ||
              !isAddress(answer.address) ||
              !answer.link.startsWith('http') ||
              Boolean(busy)
            }
            onClick={claim}
          >
            {busy ?? 'Send the claim'}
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
                        short(m.address),
                        m.kind === 'passkey' ? 'passkey' : 'browser key',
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
          <Button
            onClick={() =>
              share(`${location.origin}/p/${pot.id}`, `Join our pot “${pot.name}”`, say)
            }
          >
            Copy invite link
          </Button>
          <Telegram chat={pot.chat} />
          <button className="quiet" onClick={() => setSheet('delete')}>
            {creatorToken ? 'delete pot' : 'remove from my list'}
          </button>
        </Sheet>
      ) : null}

      {sheet === 'delete' ? (
        <DeleteSheet pot={pot} go={go} say={say} onClose={() => setSheet(null)} />
      ) : null}
    </Page>
  )
}

/** Says which Telegram chat the pot lives in, or how to put it in one. */
function Telegram({ chat }: { chat: string | null }) {
  const [bot, setBot] = useState<string | null>(null)
  useEffect(() => {
    api<{ username: string | null }>('/telegram').then(
      ({ username }) => setBot(username),
      () => setBot(null),
    )
  }, [])

  if (chat)
    return (
      <p className="fine">
        This pot lives in the Telegram chat <b>{chat}</b>. Requests show there, and anyone in the
        chat can ask the bot to pay someone.
      </p>
    )
  if (!bot) return null
  return (
    <p className="fine">
      To use this pot from Telegram, add{' '}
      <a href={`https://t.me/${bot}?startgroup=pot`} target="_blank" rel="noreferrer">
        @{bot}
      </a>{' '}
      to a group and send /pot there.
    </p>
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
