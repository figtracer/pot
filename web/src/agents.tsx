// An agent's budget on the pot's page: the agents that the pot pays for, the
// sheet that makes a pairing link, and the page that the link opens in a
// browser. The agent itself runs `pot-agent`, a command-line tool.

import { useState } from 'react'
import { cash, current, DAY, durations, fingerprint, left, per, periods } from '../../shared/agents'
import { currenciesOn, currencyOf } from '../../shared/money'
import type {
  Agent,
  BoostDetail,
  BudgetDetail,
  Pot,
  Proposal,
  RevokeDetail,
} from '../../shared/types'
import { short } from './api'
import { act, type Key } from './keys'
import type { Shell } from './main'
import { Button, copy, Field, fit, Page, Section, Sheet, Switcher } from './ui'

type Run = (label: string, task: () => Promise<Pot | void>) => Promise<void>

const day = (unix: number) =>
  new Date(unix * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short' })

const clock = (unix: number) =>
  new Date(unix * 1000).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })

const ended = (unix: number | null) => unix !== null && unix * 1000 < Date.now()

/** The command that pairs an agent with the pot, for a pairing link. */
const command = (link: string) => `bunx pot-agent pair ${link}`

/**
 * The second line of a request for an agent's key: what the call holds beyond the title. The
 * key's short form is there, so a member can compare it with what the agent printed.
 */
export function agentMeta(proposal: Proposal, who: (address: string) => string | undefined) {
  const asker = who(proposal.by) ?? short(proposal.by)
  if (proposal.kind === 'budget') {
    const { token, expiry, key } = proposal.detail as BudgetDetail
    return `${currencyOf(token).symbol} · until ${day(expiry)} · ${fingerprint(key)} · asked by ${asker}`
  }
  if (proposal.kind === 'boost') {
    const { token, expiry, key, agent } = proposal.detail as BoostDetail
    return `${currencyOf(token).symbol} · until ${clock(expiry)} · ${fingerprint(key)} · asked by ${agent}, an agent`
  }
  return `${fingerprint((proposal.detail as RevokeDetail).key)} · asked by ${asker}`
}

/** What an agent can spend, in one line: "$3.20 of $5 left today · until 7 Jan · key …3f2a". */
function standing(agent: Agent) {
  const key = agent.key ? ` · ${fingerprint(agent.key)}` : ''
  if (agent.status === 'pairing') return 'waiting for the agent to pair'
  if (agent.status === 'revoked') return `revoked${key}`
  if (agent.status === 'asked')
    return `${cash(agent.amount)} ${per(agent.period)} · waiting for approval${key}`
  if (ended(agent.expiry)) return `ended ${day(agent.expiry!)}${key}`
  const spend =
    agent.remaining === null
      ? `${cash(agent.amount)} ${per(agent.period)}`
      : `${left(agent.remaining)} of ${cash(agent.amount)} left ${current(agent.period)}`
  return `${spend} · until ${day(agent.expiry!)}${key}`
}

/** A boost under its agent, in one line. */
function boostLine(boost: Agent['boosts'][number]) {
  if (boost.status === 'asked') return `asks for ${cash(boost.amount)} once: ${boost.reason}`
  const spend = boost.remaining === null ? cash(boost.amount) : left(boost.remaining)
  return `+ ${spend} of ${cash(boost.amount)} once · until ${clock(boost.expiry)} · ${fingerprint(boost.key)}`
}

/** The agents that the pot gave a budget, and the way to give one more. */
export function Agents({
  pot,
  proposer,
  busy,
  run,
  onAdd,
}: {
  pot: Pot
  // The member who acts from this browser, if any.
  proposer: Key | undefined
  busy: string | null
  run: Run
  onAdd: () => void
}) {
  if (!pot.agents.length && !proposer) return null
  const revoke = (agent: Agent) =>
    run('Asking the group…', () =>
      act(pot.id, proposer!, `/pots/${pot.id}/proposals`, { kind: 'revoke', agent: agent.id }),
    )
  return (
    <Section title="Agents">
      {pot.agents.length ? (
        <ul className="list agents">
          {pot.agents.map((agent) => (
            <li
              key={agent.id}
              className="item"
              data-status={agent.status === 'revoked' ? 'void' : agent.status}
            >
              <span className="avatar">{(agent.name || '?').slice(0, 1).toUpperCase()}</span>
              <span className="item-main">
                {agent.name || 'An agent'}
                <em>{standing(agent)}</em>
                {agent.boosts.map((boost) => (
                  <em key={boost.id}>{boostLine(boost)}</em>
                ))}
              </span>
              {proposer && agent.status !== 'revoked' ? (
                <button
                  className="chip"
                  disabled={Boolean(busy)}
                  title={`Revoke ${agent.name || 'the agent'}: its keys stop working for good`}
                  onClick={() => revoke(agent)}
                >
                  revoke
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="fine">
          An AI agent can spend from the pot within a budget you set. Past it, the agent asks you.
        </p>
      )}
      {proposer ? (
        <button className="chip agents-add" disabled={Boolean(busy)} onClick={onAdd}>
          Give an agent a budget
        </button>
      ) : null}
    </Section>
  )
}

/**
 * Gives an agent a budget: the member sets the numbers, and the server makes a pairing link.
 * The sheet then shows what to give the agent, and waits until the agent pairs. The page
 * polls the pot, so the sheet sees the agent's key when it arrives.
 */
export function AgentSheet({
  pot,
  proposer,
  busy,
  run,
  say,
  rule,
  onClose,
  onShow,
}: {
  pot: Pot
  proposer: Key
  busy: string | null
  run: Run
  say: Shell['say']
  // How many must approve, in words: "2 of 3".
  rule: string
  onClose: () => void
  // Opens the pot on one request.
  onShow: (proposalId: string) => void
}) {
  const [name, setName] = useState('Claude')
  const [amount, setAmount] = useState('5')
  const [period, setPeriod] = useState(DAY)
  // A budget is in a currency of the pot's network, the one it holds most of by default.
  const held = currenciesOn(pot.network)
  const [token, setToken] = useState(
    (held.find((c) => c.token === pot.balances[0]?.token) ?? held[0]!).token,
  )
  const [days, setDays] = useState(30)
  const [made, setMade] = useState<{ id: string; code: string } | null>(null)

  const sound = /^\d{1,9}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0
  const symbol = currencyOf(token).symbol

  const make = () =>
    run('Making a link…', async () => {
      const { pairing, ...next } = await act<Pot & { pairing: { id: string; code: string } }>(
        pot.id,
        proposer,
        `/pots/${pot.id}/agents`,
        { name: name.trim(), amount, period, token, days },
      )
      setMade(pairing)
      return next
    })

  if (made) {
    const agent = pot.agents.find((a) => a.id === made.id)
    const link = `${location.origin}/agents/pair/${made.code}`
    const brief = `You have a budget from our group's pot "${pot.name}": ${cash(amount)} ${per(period)} in ${symbol}, for ${days} days. To take it, run \`${command(link)}\`. It makes your key and prints its last four characters: tell us those, so we can check them before we approve. Then run \`pot-agent status\` before you spend, and pay with \`pot-agent pay <address> <amount>\` or \`pot-agent fetch <url>\`. If you need more, ask with \`pot-agent ask <amount> --reason "<why>"\` and wait for our answer. Never try to get around a refusal.`
    return (
      <Sheet title={`Budget for ${name.trim() || 'an agent'}`} onClose={onClose}>
        {!agent ? (
          <>
            <p className="fine">This link ran out before the agent used it. Make a new one.</p>
            <Button tone="go" onClick={() => setMade(null)}>
              Make a new link
            </Button>
          </>
        ) : agent.status === 'pairing' ? (
          <>
            <p className="fine">
              Give the agent this command. It makes the agent's key and asks the pot for the budget.
              The link works once, for 30 minutes.
            </p>
            <button
              className="code"
              title="Copy the command"
              onClick={() => copy(command(link), say, 'Command')}
            >
              {command(link)}
            </button>
            <p className="fine">Or paste this into the agent:</p>
            <button
              className="code code-text"
              title="Copy the text"
              onClick={() => copy(brief, say, 'Text')}
            >
              {brief}
            </button>
            <div className="request-acts">
              <button className="chip" onClick={() => copy(command(link), say, 'Command')}>
                Copy command
              </button>
              <button className="chip" onClick={() => copy(brief, say, 'Text')}>
                Copy text
              </button>
            </div>
            <p className="held waiting" role="status">
              Waiting for the agent…
            </p>
          </>
        ) : (
          <>
            <p className="fine">
              {agent.name} paired with {fingerprint(agent.key!)}. Check that the agent printed the
              same four characters, then approve the request. {rule} must approve it.
            </p>
            <Button
              tone="go"
              onClick={() => {
                onClose()
                if (agent.proposalId) onShow(agent.proposalId)
              }}
            >
              See the request
            </Button>
          </>
        )}
      </Sheet>
    )
  }

  return (
    <Sheet title="Give an agent a budget" onClose={onClose}>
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
      <div className="picks">
        {periods.map((p) => (
          <button key={p} data-on={p === period} onClick={() => setPeriod(p)}>
            {per(p)}
          </button>
        ))}
      </div>
      <div className="picks">
        {held.map((c) => (
          <button key={c.token} data-on={c.token === token} onClick={() => setToken(c.token)}>
            <i style={{ background: c.color }} />
            {c.symbol}
          </button>
        ))}
      </div>
      <Field
        label="Agent"
        value={name}
        maxLength={24}
        placeholder="its name"
        onChange={(e) => setName(e.target.value)}
      />
      <div className="labelled">
        <span>For</span>
        <div className="picks picks-left">
          {durations.map((d) => (
            <button key={d} data-on={d === days} onClick={() => setDays(d)}>
              {d} days
            </button>
          ))}
        </div>
      </div>
      <p className="fine">
        {sound
          ? `The agent spends up to ${cash(amount)} ${per(period)} by itself. Past that it asks the group. The budget needs ${rule} to approve, and any member can revoke it.`
          : 'Give an amount such as 5.'}
      </p>
      <Button tone="go" disabled={!sound || Boolean(busy)} onClick={make}>
        {busy ?? 'Make a pairing link'}
      </Button>
    </Sheet>
  )
}

/** What a pairing link shows in a browser: it is for an agent, and here is how to use it. */
export function PairingPage({ code, go, say }: Shell & { code: string }) {
  const link = `${location.origin}/agents/pair/${code}`
  return (
    <Page onHome={() => go('/')}>
      <Switcher go={go} />
      <div className="intro">
        <p className="eyebrow">Pairing link</p>
        <h1 className="title">This link is for an AI agent</h1>
        <p className="lede">
          Give it to the agent with this command. The agent makes its own key, and the members of
          the pot approve its budget.
        </p>
      </div>
      <button
        className="code"
        title="Copy the command"
        onClick={() => copy(command(link), say, 'Command')}
      >
        {command(link)}
      </button>
      <p className="fine">The link works once, for 30 minutes after a member made it.</p>
    </Page>
  )
}
