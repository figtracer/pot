// One pot: its lobby while friends join, then the pot itself. The panel
// says what the pot holds and what to do next; the 3D pot shows it.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isAddress } from 'viem'
import { cash, describeAgent, isAgentKind } from '../../shared/agents'
import { currencies, currenciesOn, currencyOf, type Glaze } from '../../shared/money'
import { explorer } from '../../shared/network'
import type {
  BoostDetail,
  ConfigDetail,
  Member,
  PayDetail,
  Pot,
  Proposal,
} from '../../shared/types'
import { AgentSheet, agentMeta, Agents } from './agents'
import { api, dollars, forget, known, remember, short, usd } from './api'
import {
  act,
  createLocal,
  createPasskey,
  dropFriends,
  held,
  join as joinPot,
  type Key as HeldKey,
  passkeysWork,
  ready,
  self,
  sign,
} from './keys'
import type { Shell } from './main'
import { Approvals, Caption, People, Receipt, weightOf as signedWeight } from './multisig'
import { setKnock, withDirector } from './Scene'
import {
  Button,
  copy,
  Face,
  Field,
  fit,
  Page,
  Section,
  Sheet,
  Swatches,
  Switcher,
  toClipboard,
} from './ui'
import { prepare, send } from './wallet'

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
  // The server said that there is no such pot, as opposed to not answering.
  const [gone, setGone] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  // False once the page is left. An answer that comes after that changes nothing, so a pot
  // that was just deleted or taken off the list does not come back.
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const load = useCallback(
    () =>
      api(`/pots/${id}`)
        .then((next) => {
          if (!live.current) return
          setPot(next)
          remember({ id: next.id, name: next.name, color: next.color })
          // A key with no token here proves itself at its next request. Its challenge is
          // fetched now, so that press goes straight to the passkey prompt.
          ready(next)
        })
        .catch((error: { status?: number }) => {
          if (!live.current) return
          // A pot that its creator deleted leaves the page and this browser's list.
          if (error.status === 404) {
            forget(id)
            setMissing(true)
            setGone(true)
            return setPot(null)
          }
          setPot((current) => (current ? current : (setMissing(true), null)))
        }),
    [id],
  )

  // The pot changes when other members act, so ask the server often. A pot that is gone
  // stays gone, so the asking stops.
  useEffect(() => {
    if (gone) return
    load()
    const timer = setInterval(() => document.hidden || load(), 2000)
    return () => clearInterval(timer)
  }, [load, gone])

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

/**
 * An amount as it is signed: two decimals as money has, and more only when the
 * amount has them, so "0.000001" never reads as "0.00".
 */
const exact = (amount: string) => {
  const [whole = '0', part = ''] = amount.split('.')
  const decimals = part.replace(/0+$/, '').padEnd(2, '0')
  return `${Number(whole).toLocaleString('en-US')}.${decimals}`
}

/**
 * The pot's address, in two lines of the same length. A press copies it, and a
 * small "copied" rises from the box and fades.
 */
function AddressBox({ address, say }: { address: string; say: Shell['say'] }) {
  // Counts the copies, so each press starts the animation again.
  const [copied, setCopied] = useState(0)
  return (
    <button
      className="address"
      title="Copy the address"
      aria-label={`Copy the address ${address}`}
      onClick={() =>
        toClipboard(address).then(
          () => setCopied((n) => n + 1),
          // No clipboard here: show the address, so it can be copied by hand.
          () => say(address),
        )
      }
    >
      <span>
        {address.slice(0, 21)}
        <wbr />
        {address.slice(21)}
      </span>
      {copied ? (
        <i key={copied} className="address-copied" role="status">
          copied
        </i>
      ) : null}
    </button>
  )
}

/**
 * Hands a link to the phone's share sheet, so it can go to any chat. On a
 * desktop the link is copied.
 */
function share(url: string, text: string, say: Shell['say']) {
  // Desktop browsers have `navigator.share` too, but there it shows little or nothing, so
  // only a touch screen gets the share sheet.
  if (navigator.share && matchMedia('(pointer: coarse)').matches)
    navigator.share({ text, url }).catch((error: Error) => {
      if (error?.name !== 'AbortError') copy(url, say, 'Link')
    })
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
  // A place that someone else took under this browser's key is not a place yet: the person
  // joins, and the proof of the key takes it back.
  const joined = mine.some((k) => k.named)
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
    run('Joining…', () => joinPot(pot, key))
  }

  // The server refuses a weight for a key that is not in the lobby, such as one for a
  // person who was taken out after the creator set it.
  const seal = () =>
    run('Starting the pot…', () =>
      api(`/pots/${pot.id}/seal`, {
        threshold,
        weights: Object.fromEntries(pot.members.map((m) => [m.address, weights[m.address] ?? 1])),
        creatorToken,
      }),
    )

  const remove = (member: Member) =>
    run(`Taking ${member.name} out…`, () =>
      api(`/pots/${pot.id}/members/remove`, { member: member.address, creatorToken }),
    )

  const paint = (color: Glaze) =>
    run('Repainting…', () => act(pot.id, me!, `/pots/${pot.id}/color`, { color }))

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
              const own = mine.some((k) => same(k.address, m.address))
              const face = (
                <Face
                  key={m.address}
                  name={m.name}
                  on
                  tag={weight > 1 ? `×${weight}` : own ? 'you' : undefined}
                  hint={creatorToken ? 'Tap to make this approval count more' : undefined}
                  onClick={
                    creatorToken
                      ? () => setWeights({ ...weights, [m.address]: (weight % 3) + 1 })
                      : undefined
                  }
                />
              )
              // The creator can take anyone else out before the pot starts: a person who
              // joined by mistake, or a place that someone took under a friend's key.
              return creatorToken && !own ? (
                <span key={m.address} className="face-with-chip">
                  {face}
                  <button
                    className="chip chip-small"
                    disabled={Boolean(busy)}
                    title={`Take ${m.name} out of the pot`}
                    onClick={() => remove(m)}
                  >
                    remove
                  </button>
                </span>
              ) : (
                face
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
        approve.{' '}
        {pot.network === 'testnet'
          ? 'It is on Tempo testnet, so its money is test money.'
          : 'It holds real money.'}
      </p>
      <button className="quiet" onClick={() => setLeaving(true)}>
        {creatorToken ? 'Delete this pot' : 'Remove from my list'}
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
  // A key that the members gave an agent keeps working on Tempo after the pot is deleted here.
  const now = Date.now() / 1000
  const agentKeys =
    pot.status === 'open' &&
    pot.agents.some(
      (a) =>
        (a.status === 'active' && (a.expiry ?? 0) > now) ||
        a.boosts.some((b) => b.status === 'active' && b.expiry > now),
    )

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

  // A real pot with money in it stays: its stored configuration is the only way to reach
  // that money, so the server refuses to delete it.
  if (creatorToken && funded && !pot.demo)
    return (
      <Sheet title="Pay the money out first" onClose={onClose}>
        <p className="fine">
          “{pot.name}” holds ${usd(pot.balance)}. A pot with money in it cannot be deleted, because
          that would lock the money for good. Pay it out, then delete the pot.
        </p>
        <Button tone="go" onClick={onClose}>
          Keep it
        </Button>
      </Sheet>
    )

  // A real pot keeps its agents' keys in check only while it exists here, so the server refuses
  // to delete it while one of them can still sign.
  if (creatorToken && agentKeys && !pot.demo)
    return (
      <Sheet title="Revoke the agents first" onClose={onClose}>
        <p className="fine">
          An agent of “{pot.name}” still holds a key. The key would keep working on Tempo after the
          pot is gone from here, where nobody could revoke it any more. Revoke the agents, then
          delete the pot.
        </p>
        <Button tone="go" onClick={onClose}>
          Keep it
        </Button>
      </Sheet>
    )

  return (
    <Sheet title={creatorToken ? 'Delete this pot?' : 'Remove this pot?'} onClose={onClose}>
      {creatorToken ? (
        <p className="fine">
          “{pot.name}” goes away for every member, and this cannot be undone.
          {pot.address
            ? pot.demo && funded
              ? ` Its test money, $${usd(pot.balance)}, stays in its account on Tempo.`
              : ' Its empty account stays on Tempo.'
            : ''}
          {agentKeys
            ? ' Its agents keep their keys on Tempo until the keys expire, unless you revoke them first.'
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
  // How the pot's network reads where money comes in. Only testnet needs its name said.
  const tempo = pot.network === 'testnet' ? 'Tempo testnet' : 'Tempo'
  const voters = mine.filter((k) => k.status === 'active')
  const proposer = voters.find((k) => k.self) ?? voters[0]
  const listed = known().find((p) => p.id === pot.id)
  const creatorToken = listed?.creatorToken

  const [sheet, setSheet] = useState<
    'pay' | 'add' | 'members' | 'join' | 'delete' | 'agent' | null
  >(null)
  const [amount, setAmount] = useState('')
  const [to, setTo] = useState('')
  const [memo, setMemo] = useState('')
  const [token, setToken] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  // The Add money sheet has its own amount and currency, apart from the Pay sheet's.
  const [adding, setAdding] = useState('')
  const [addToken, setAddToken] = useState<string | null>(null)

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
    document.getElementById(`request-${id}`)?.scrollIntoView({ block: 'nearest' })
  }, [open])
  // Only an active member has a name here. A person who only asked to join picked their own
  // name, so an address must not pass as a member through it.
  const who = (address: string) =>
    pot.members.find((m) => m.status === 'active' && same(m.address, address))?.name
  // A payment is in a currency the pot holds: the one picked, or else the largest.
  const paying = currencyOf(
    pot.balances.find((b) => same(b.token, token ?? ''))?.token ?? pot.balances[0]?.token,
  )
  const sending = currencyOf(addToken ?? undefined)
  const sound = /^\d{1,9}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0
  const holds = dollars(pot.balances.find((b) => same(b.token, paying.token))?.amount ?? '0')
  // Why the payment cannot be asked for yet, said in the sheet and not after a round trip.
  const trouble = !amount
    ? null
    : !sound
      ? 'Give an amount such as 12.50.'
      : Number(amount) > holds
        ? `The pot holds $${holds.toFixed(2)} ${paying.symbol}.`
        : !to
          ? null
          : !isAddress(to)
            ? 'That address is not valid.'
            : /^0x0{40}$/i.test(to) || same(to, pot.address ?? '')
              ? 'Pick someone other than the pot itself.'
              : null
  const ready = sound && isAddress(to) && !trouble

  const propose = (body: Record<string, unknown>) =>
    run('Asking the group…', async () => {
      const next = await act(pot.id, proposer!, `/pots/${pot.id}/proposals`, body)
      setSheet(null)
      return next
    })

  // The form empties only when the request was made. A refusal keeps what was typed.
  const pay = () =>
    run('Asking the group…', async () => {
      const next = await act(pot.id, proposer!, `/pots/${pot.id}/proposals`, {
        kind: 'pay',
        to,
        amount,
        memo,
        token: paying.token,
      })
      setSheet(null)
      setAmount('')
      setTo('')
      setMemo('')
      return next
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

  // A real pot takes money from anyone's wallet. Tempo Wallet opens with the amount, the
  // currency and the pot's address, and the person approves the transfer there.
  const sendable = /^\d{1,9}(\.\d{1,6})?$/.test(adding) && Number(adding) > 0
  const sendIn = () =>
    run('Waiting for Tempo Wallet…', async () => {
      await send(pot.network, {
        amount: adding,
        to: pot.address!,
        token: sending.token,
        note: `Into “${pot.name}”`,
      }).catch((error: Error & { code?: string }) => {
        // The person closed Tempo's window or refused there: say what that means for the money.
        throw error?.name === 'AbortError' ||
          error?.code === 'access_denied' ||
          /closed|cancel|reject|denied/i.test(error?.message ?? '')
          ? new Error('Nothing was sent.')
          : error
      })
      setSheet(null)
      setAdding('')
      say('Sent. The pot shows it in a moment.')
      return api(`/pots/${pot.id}`)
    })
  useEffect(() => {
    if (sheet === 'add' && !pot.demo) void prepare(pot.network).catch(() => {})
  }, [sheet, pot.demo, pot.network])

  const ask = (key: HeldKey) => {
    setSheet(null)
    run('Asking to join…', () => joinPot(pot, key))
  }

  const paint = (color: Glaze) =>
    run('Repainting…', () => act(pot.id, proposer!, `/pots/${pot.id}/color`, { color }))

  const title = (p: Proposal) => {
    if (isAgentKind(p.kind)) return describeAgent(p)
    if (p.kind !== 'pay') return (p.detail as ConfigDetail).summary
    const detail = p.detail as PayDetail
    return `Pay $${exact(detail.amount)} to ${who(detail.to) ?? short(detail.to)}`
  }

  /** What a request does, in lower case, after "1 more to": "pay $20.00 to Bruno". */
  const doing = (p: Proposal) => {
    if (p.kind === 'boost') {
      const { agent, amount } = p.detail as BoostDetail
      return `give ${agent} ${cash(amount)} once`
    }
    return title(p).replace(/^./, (first) => first.toLowerCase())
  }

  /** Opens the pot on one request, as a link to it does. */
  const showRequest = (id: string) => {
    setPicked(id)
    requestAnimationFrame(() =>
      document
        .getElementById(`request-${id}`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' }),
    )
  }

  /** The link that opens the pot on one request, with its own preview in a chat. */
  const requestLink = (p: Proposal) => `${location.origin}/p/${pot.id}?request=${p.id}`

  const weightOf = (p: Proposal) => signedWeight(pot, p)

  const approved = (p: Proposal | undefined, address: string) =>
    Boolean(p?.approvals.some((a) => same(a, address)))
  const myTurn = Boolean(focus && me && me.status === 'active' && !approved(focus, me.address))

  // Two knocks on the 3D pot are this member's approval of the first request. One knock
  // only says so: a browser key signs with no prompt, so a stray press on the pot must not
  // be enough to pay. A passkey has the same rule.
  const knock = useRef<() => void>(() => {})
  const armed = useRef<{ id: string; until: number } | null>(null)
  knock.current = () => {
    if (!focus || !me || !myTurn || busy) return
    const second = armed.current?.id === focus.id && Date.now() < armed.current.until
    armed.current = second ? null : { id: focus.id, until: Date.now() + 4000 }
    if (second) approve(focus, me)
    else say(`Knock again to approve: ${title(focus)}`)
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

  return (
    <Page
      onHome={() => go('/')}
      color={pot.color}
      stage={
        <Caption
          pot={pot}
          proposal={focus}
          doing={focus ? doing(focus) : undefined}
          sent={pot.proposals.find((p) => p.id === landed)}
        />
      }
    >
      <Switcher current={pot.id} go={go} />

      <div className="intro">
        <h1 className="title">{pot.name}</h1>
        <p className="balance" data-dim={pot.balance == null}>
          <small>$</small>
          {usd(pot.balance)}
        </p>
        {/* One line: what the pot holds, or what it is doing now. */}
        {busy ? (
          <p className="held">{busy}</p>
        ) : (
          <ul className="held">
            {pot.balances.map((b) => (
              <li key={b.token}>
                <i style={{ background: currencyOf(b.token).color }} />
                {usd(b.amount)} <span>{currencyOf(b.token).symbol}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {open.length ? (
        <ul className="requests">
          {open.map((p) => {
            const detail = p.detail as PayDetail
            return (
              <li key={p.id} id={`request-${p.id}`} className="request" data-focus={p === focus}>
                <p className="request-title">{title(p)}</p>
                <p className="request-meta">
                  {isAgentKind(p.kind) ? (
                    `${agentMeta(p, who)} · `
                  ) : (
                    <>
                      {p.kind === 'pay' ? `${currencyOf(detail.token).symbol} · ` : ''}
                      {p.kind === 'pay' && detail.memo ? `${detail.memo} · ` : ''}
                      asked by{' '}
                      {detail.asker
                        ? `${detail.asker} in the chat`
                        : (who(p.by) ?? short(p.by))}{' '}
                      ·{' '}
                    </>
                  )}
                  {ago(p.createdAt)}
                </p>
                <Approvals
                  pot={pot}
                  proposal={p}
                  keys={voters}
                  busy={Boolean(busy)}
                  onApprove={(key) => approve(p, key)}
                />
                <div className="request-acts">
                  <span>Ask the others</span>
                  <a
                    className="chip"
                    href={whatsapp(requestLink(p), `Approve: ${title(p)}`)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    WhatsApp
                  </a>
                  <button
                    className="chip"
                    onClick={() => share(requestLink(p), `Approve: ${title(p)}`, say)}
                  >
                    Share
                  </button>
                  {/* An agent's request has no member behind it, so any member can turn it down. */}
                  {proposer &&
                  (same(p.by, proposer.address) || p.kind === 'budget' || p.kind === 'boost') ? (
                    <button
                      className="quiet"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        run(same(p.by, proposer.address) ? 'Cancelling…' : 'Turning down…', () =>
                          act(pot.id, proposer, `/proposals/${p.id}/cancel`),
                        )
                      }
                    >
                      {same(p.by, proposer.address) ? 'cancel' : 'turn down'}
                    </button>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}

      <People pot={pot} wants={proposer ? pending.length : 0} onOpen={() => setSheet('members')} />

      {proposer ? (
        <>
          <div className="pair">
            <Button
              tone={open.length ? 'plain' : 'go'}
              disabled={empty}
              onClick={() => setSheet('pay')}
            >
              Pay
            </Button>
            <Button onClick={() => setSheet('add')}>Add money</Button>
          </div>
          {!pot.proposals.length ? (
            <p className="fine">
              {empty
                ? 'Add money first. Then press Pay to ask the group.'
                : `Press Pay to ask the group. The money moves when ${rule(pot)} approve.`}
            </p>
          ) : null}
        </>
      ) : mine.some((k) => k.named) ? (
        <p className="note">You asked to join. The members have to let you in.</p>
      ) : (
        <Button tone="go" disabled={Boolean(busy)} onClick={() => setSheet('join')}>
          Ask to join this pot
        </Button>
      )}

      <Agents pot={pot} proposer={proposer} busy={busy} run={run} onAdd={() => setSheet('agent')} />

      {past.length ? (
        <Section title="Activity">
          <ul className="list">
            {past.map((p) => (
              <li key={p.id} className="item item-wrap" data-status={p.status}>
                <span className="item-main">
                  {p.status === 'sent' ? title(p).replace(/^Pay /, 'Paid ') : title(p)}
                  {/* The memo has its own line, so a long one does not hide who approved. */}
                  {p.kind === 'pay' && (p.detail as PayDetail).memo ? (
                    <em>
                      {currencyOf((p.detail as PayDetail).token).symbol} ·{' '}
                      {(p.detail as PayDetail).memo}
                    </em>
                  ) : null}
                  <em>
                    {p.status === 'sent'
                      ? `approved by ${p.approvals.map((a) => who(a) ?? short(a)).join(' + ')} · ${ago(p.createdAt)}`
                      : p.status === 'void'
                        ? // A member cancelled it or turned it down, or a change of members ended it.
                          /^(cancelled|turned down)/i.test(p.error ?? 'Cancelled')
                          ? (p.error ?? 'Cancelled').replace(/\.$/, '').toLowerCase()
                          : `ended · ${p.error}`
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

      {/* Last on the page, so it is easy to find and hard to press by accident. */}
      {listed ? (
        <button className="quiet" onClick={() => setSheet('delete')}>
          {creatorToken ? 'Delete this pot' : 'Remove from my list'}
        </button>
      ) : null}

      {sheet === 'add' ? (
        <Sheet title="Add money" onClose={() => setSheet(null)}>
          {pot.demo ? (
            <>
              <p className="fine">
                Send any supported dollar to the pot's address. It shows up here by itself.
              </p>
              <AddressBox address={pot.address!} say={say} />
              <ul className="held held-sheet">
                {currenciesOn(pot.network).map((c) => (
                  <li key={c.token}>
                    <i style={{ background: c.color }} />
                    {c.symbol}
                  </li>
                ))}
              </ul>
              <Button tone="go" disabled={Boolean(busy)} onClick={fund}>
                {busy ?? 'Get test money'}
              </Button>
              <p className="fine">This is a demo pot. Test money is free and worth nothing.</p>
            </>
          ) : (
            <>
              <label className="amount">
                <span>$</span>
                <input
                  autoFocus
                  inputMode="decimal"
                  value={adding}
                  style={fit(adding)}
                  placeholder="0"
                  onChange={(e) =>
                    setAdding(e.target.value.replace(',', '.').replace(/[^\d.]/g, ''))
                  }
                />
              </label>
              <div className="picks">
                {currenciesOn(pot.network).map((c) => (
                  <button
                    key={c.token}
                    data-on={same(c.token, sending.token)}
                    onClick={() => setAddToken(c.token)}
                  >
                    <i style={{ background: c.color }} />
                    {c.symbol}
                  </button>
                ))}
              </div>
              <Button tone="go" disabled={!sendable || Boolean(busy)} onClick={sendIn}>
                {busy ?? `Send ${sending.symbol} from Tempo Wallet`}
              </Button>
              <p className="fine">
                Tempo Wallet opens with the amount and this pot's address. You approve the transfer
                there. Anyone can add money, not only members.
              </p>
              <p className="fine">
                Or send {sending.symbol} on {tempo} to the pot's address:
              </p>
              <AddressBox address={pot.address!} say={say} />
              {pot.network === 'testnet' ? (
                <p className="fine">This pot is on Tempo testnet. Its money is test money.</p>
              ) : null}
            </>
          )}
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
              style={fit(amount)}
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
          <p className="fine">{trouble ?? `Nothing moves until ${rule(pot)} approve.`}</p>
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
                    <>
                      <button
                        className="chip chip-go"
                        disabled={Boolean(busy)}
                        onClick={() => propose({ kind: 'add', member: m.address })}
                      >
                        let in
                      </button>
                      {/* One member is enough to say no: nothing changes on Tempo. */}
                      <button
                        className="chip"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          run('Turning down…', () =>
                            act(pot.id, proposer, `/pots/${pot.id}/members/reject`, {
                              member: m.address,
                            }),
                          )
                        }
                      >
                        turn down
                      </button>
                    </>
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
          {/* The pot on Tempo: one account that the members sign for together. */}
          <p className="address-line">
            <span>Multisig account on {tempo}</span>
            <button onClick={() => copy(pot.address!, say, 'Address')} title="Copy the address">
              {short(pot.address!)}
            </button>
            <a
              href={`${explorer(pot.network)}/address/${pot.address}`}
              target="_blank"
              rel="noreferrer"
            >
              explorer ↗
            </a>
          </p>
        </Sheet>
      ) : null}

      {sheet === 'agent' && proposer ? (
        <AgentSheet
          pot={pot}
          proposer={proposer}
          busy={busy}
          run={run}
          say={say}
          rule={rule(pot)}
          onClose={() => setSheet(null)}
          onShow={showRequest}
        />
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
