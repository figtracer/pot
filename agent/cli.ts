#!/usr/bin/env bun
// pot-agent: spends from a pot within the budget its members gave, and asks
// them for more. See SKILL.md for how an AI agent should use it.
//
//   pot-agent pair <link> [--name <name>] [--wait]
//   pot-agent status
//   pot-agent pay <to> <amount> [--token <address>] [--memo <text>]
//   pot-agent ask <amount> --reason <text> [--wait]
//   pot-agent fetch <url> [-X <method>] [-d <body>]
//   pot-agent tempo
//
// Every command takes --server <url>, --pot <id> and --json. The keys live in
// ~/.pot-agent/<pot id>.json, or under $POT_AGENT_DIR, readable by the user
// alone. The tool never prints a key.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { formatUnits, parseUnits } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { cash, current, fingerprint, left, per } from '../shared/agents'
import { currencyOf, decimals } from '../shared/money'
import {
  AgentError,
  ask,
  fetchPaid,
  pair,
  parseLink,
  pay,
  potView,
  type Server,
  status,
  type Wallet,
} from './lib'

const DEFAULT_SERVER = 'https://pot.figtracer.com'

/** Pot runs on Tempo's testnet, Moderato. */
const TESTNET = 42431

/** How often a command that waits looks at the pot. The page of a pot looks as often. */
const POLL_MS = 3000

/** How long a command waits for the members before it stops. They approve on their phones. */
const WAIT_MS = 30 * 60_000

const dir = process.env.POT_AGENT_DIR ?? join(homedir(), '.pot-agent')

// The command line: positional words and flags. A flag that takes a value takes the next word.
const valued = new Set(['--server', '--pot', '--name', '--token', '--memo', '--reason', '-X', '-d'])
const words: string[] = []
const flags: Record<string, string | true> = {}
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const word = argv[i]!
  if (valued.has(word)) flags[word] = argv[++i] ?? ''
  else if (word.startsWith('--')) flags[word] = true
  else words.push(word)
}
const json = flags['--json'] === true
const flag = (name: string) =>
  typeof flags[name] === 'string' ? (flags[name] as string) : undefined

/** Prints the answer: JSON for an agent that asked for it, else the lines for a person. */
function out(value: Record<string, unknown>, lines: string[]) {
  if (json) console.log(JSON.stringify(value, null, 2))
  else for (const line of lines) console.log(line)
}

function fail(message: string, code = 1, detail: Record<string, unknown> = {}): never {
  if (json) console.log(JSON.stringify({ error: message, ...detail }, null, 2))
  else console.error(message)
  process.exit(code)
}

const day = (unix: number) =>
  new Date(unix * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short' })

const clock = (unix: number) =>
  new Date(unix * 1000).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })

// A wallet file holds private keys, so it is made readable by its owner alone, and so is its
// folder. The mode is set again after each write, in case the file existed with another.
function save(wallet: Wallet) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, `${wallet.pot.id}.json`)
  writeFileSync(file, JSON.stringify(wallet, null, 2), { mode: 0o600 })
  chmodSync(file, 0o600)
}

/** The wallet of the pot that `--pot` names, or of the one pot this agent has. */
function load(): Wallet {
  const named = flag('--pot')
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []
  const file = named ? `${named}.json` : files.length === 1 ? files[0] : undefined
  if (!file || !files.includes(file))
    fail(
      !files.length
        ? 'This agent has no budget yet. Ask the members for a pairing link, then run: pot-agent pair <link>'
        : named
          ? `This agent has no budget from the pot ${named}.`
          : `This agent has budgets from ${files.length} pots. Pick one with --pot <id>: ${files.map((f) => f.slice(0, -5)).join(', ')}`,
    )
  return JSON.parse(readFileSync(join(dir, file), 'utf8')) as Wallet
}

const serverOf = (wallet?: Wallet): Server => ({
  url: (flag('--server') ?? wallet?.server ?? DEFAULT_SERVER).replace(/\/$/, ''),
})

/** Waits until `check` returns a value, looking at the pot every few seconds. */
async function waitFor<T>(check: () => Promise<T | null>) {
  const until = Date.now() + WAIT_MS
  while (Date.now() < until) {
    const value = await check().catch(() => null)
    if (value !== null) return value
    await Bun.sleep(POLL_MS)
  }
  fail('The members did not answer in 30 minutes. Run the command again to keep waiting.')
}

/** What a key has left, in words: "$3.20 of $5 left today, renews 9 Dec 10:01". */
function budgetLine(s: {
  amount: string
  period: number
  remaining: string | null
  periodEnd: number | null
}) {
  if (s.remaining === null) return `${cash(s.amount)} ${per(s.period)}`
  const renews = s.periodEnd ? `, renews ${clock(s.periodEnd)}` : ''
  return `${left(s.remaining)} of ${cash(s.amount)} left ${current(s.period)}${renews}`
}

async function pairCommand() {
  const [, link] = words
  if (!link) fail('Give the pairing link: pot-agent pair <link>')
  const parsed = parseLink(link)
  const server: Server = { url: (flag('--server') ?? parsed.server).replace(/\/$/, '') }
  const key = generatePrivateKey()
  const address = privateKeyToAccount(key).address
  const paired = await pair(server, parsed.code, key, flag('--name'))
  const { detail } = paired.proposal
  const wallet: Wallet = {
    server: server.url,
    pot: paired.pot,
    agentId: paired.agent.id,
    token: detail.token,
    key,
    boosts: [],
  }
  save(wallet)
  const budget = `${cash(detail.amount)} ${per(detail.period)} in ${currencyOf(detail.token).symbol}, until ${day(detail.expiry)}`
  out(
    {
      pot: paired.pot,
      agent: paired.agent,
      proposal: paired.proposal.id,
      budget: detail,
      key: address,
      fingerprint: fingerprint(address),
    },
    [
      `Paired with the pot "${paired.pot.name}".`,
      `The members set your budget: ${budget}.`,
      `Your key: ${fingerprint(address)} (${address})`,
      'The members must approve it on their phones. They can compare the key above with what they see.',
    ],
  )
  if (flags['--wait'] !== true) return
  const ended = await waitFor(async () => {
    const pot = await potView(server, paired.pot.id)
    const agent = pot.agents.find((a) => a.id === paired.agent.id)
    const proposal = pot.proposals.find((p) => p.id === paired.proposal.id)
    if (agent?.status === 'active') return 'active'
    if (!agent || agent.status === 'refused' || (proposal && proposal.status !== 'open'))
      return proposal?.status === 'sent' ? 'active' : 'refused'
    return null
  })
  if (ended !== 'active') fail('The members turned the budget down.', 3, { status: ended })
  out({ status: 'active' }, [
    `Approved. You can spend ${cash(detail.amount)} ${current(detail.period)}.`,
  ])
}

async function statusCommand() {
  const wallet = load()
  const s = await status(serverOf(wallet), wallet.key)
  const symbol = currencyOf(s.token).symbol
  const state =
    s.status === 'active'
      ? s.expiry * 1000 < Date.now()
        ? `ended ${day(s.expiry)}`
        : `${budgetLine(s)}. Until ${day(s.expiry)}.`
      : s.status === 'asked'
        ? 'waiting for the members to approve your budget.'
        : s.status === 'revoked'
          ? 'revoked. You cannot spend from this pot.'
          : 'turned down. Ask the members for a new pairing link.'
  out({ ...s }, [
    `${s.pot.name} (${symbol}): ${state}`,
    ...s.boosts.map(
      (b) =>
        `One-time ${fingerprint(b.key)}: ${b.remaining === null ? cash(b.amount) : left(b.remaining)} of ${cash(b.amount)} left, until ${clock(b.expiry)}.`,
    ),
    ...s.asks.map(
      (a) =>
        `Ask for ${cash(a.amount)} (${a.reason}): ${a.status === 'asked' ? 'waiting for the members' : 'turned down'}.`,
    ),
  ])
}

/** Says what is left and how to ask, when every key has too little. */
function overLimit(error: AgentError, wallet: Wallet, amount: string): never {
  const { remaining, periodEnd } = error.detail as { remaining: string; periodEnd: number | null }
  const renews = periodEnd ? `, and it renews ${clock(periodEnd)}` : ''
  fail(
    `Over the limit: the budget has ${left(remaining)} left${renews}. To ask the pot for more, run: pot-agent ask ${amount} --reason "<why, in a few words>"`,
    2,
    { code: 'limit', ...error.detail, pot: wallet.pot.id },
  )
}

async function payCommand() {
  const [, to, amount] = words
  if (!to || !amount) fail('Give a recipient and an amount: pot-agent pay <to> <amount>')
  const wallet = load()
  try {
    const paid = await pay(wallet, to, amount, { token: flag('--token'), memo: flag('--memo') })
    out({ ...paid, to, amount }, [
      `Paid ${cash(amount)} ${currencyOf(wallet.token).symbol} to ${to} from "${wallet.pot.name}"${paid.boost ? ' with a one-time key' : ''}.`,
      `Transaction ${paid.hash}`,
    ])
  } catch (error) {
    if (error instanceof AgentError && error.code === 'limit') overLimit(error, wallet, amount)
    throw error
  }
}

async function askCommand() {
  const [, amount] = words
  const reason = flag('--reason')
  if (!amount || !reason)
    fail('Give an amount and a reason: pot-agent ask <amount> --reason <text>')
  const wallet = load()
  const server = serverOf(wallet)
  // The new key is saved before the ask goes, so it is never lost.
  const key = generatePrivateKey()
  const address = privateKeyToAccount(key).address
  wallet.boosts.push({ key, address })
  save(wallet)
  const asked = await ask(server, wallet.key, amount, reason, address)
  wallet.boosts = wallet.boosts.map((b) =>
    b.address === address ? { ...b, proposalId: asked.id } : b,
  )
  save(wallet)
  out({ id: asked.id, key: address, amount, reason }, [
    `Asked "${wallet.pot.name}" for ${cash(amount)} once: ${reason}.`,
    `The members approve it on their phones. The new key is ${fingerprint(address)}.`,
  ])
  if (flags['--wait'] !== true) return
  const ended = await waitFor(async () => {
    const pot = await potView(server, wallet.pot.id)
    const proposal = pot.proposals.find((p) => p.id === asked.id)
    return proposal && proposal.status !== 'open' ? proposal.status : null
  })
  if (ended !== 'sent') fail('The members turned the ask down.', 3, { status: ended })
  out({ status: 'approved' }, [
    `Approved. You can spend ${cash(amount)} once, within 24 hours. pot-agent pay and fetch use it by themselves.`,
  ])
}

async function fetchCommand() {
  const [, url] = words
  if (!url) fail('Give a URL: pot-agent fetch <url>')
  const wallet = load()
  const body = flag('-d')
  const method = flag('-X') ?? (body === undefined ? 'GET' : 'POST')
  try {
    const { response, paid } = await fetchPaid(wallet, url, {
      method,
      ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/json' } }),
    })
    const text = await response.text()
    if (json) console.log(JSON.stringify({ status: response.status, paid, body: text }, null, 2))
    else {
      if (paid)
        console.error(
          `Paid ${left(paid.amount)} ${currencyOf(wallet.token).symbol} from "${wallet.pot.name}"${paid.boost ? ' with a one-time key' : ''}.`,
        )
      console.log(text)
    }
    if (!response.ok) process.exit(1)
  } catch (error) {
    if (error instanceof AgentError && error.code === 'limit')
      overLimit(error, wallet, formatUnits(BigInt(String(error.detail.amount)), decimals))
    throw error
  }
}

/**
 * Makes a separate home for the Tempo CLI whose wallet is the pot and whose one key is the
 * agent's budget key, and a small `tempo` script that runs the real CLI in it. A tool that pays
 * through the Tempo CLI, such as Fission with FISSION_TEMPO, then spends from the pot, and
 * Tempo holds it to the budget. The user's own Tempo wallet is not touched.
 */
async function tempoCommand() {
  const wallet = load()
  const s = await status(serverOf(wallet), wallet.key)
  if (s.status !== 'active') fail('The members have not approved the budget yet.')
  const real = process.env.TEMPO_BIN ?? join(homedir(), '.tempo', 'bin', 'tempo')
  if (!existsSync(real)) fail(`The Tempo CLI is not at ${real}. Install it, or set TEMPO_BIN.`)
  const home = join(dir, 'tempo', wallet.pot.id)
  mkdirSync(join(home, '.tempo', 'wallet'), { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  // The CLI finds its extensions, such as `tempo request`, next to itself in ~/.tempo/bin.
  const bin = join(home, '.tempo', 'bin')
  if (!existsSync(bin)) symlinkSync(dirname(real), bin)
  const address = privateKeyToAccount(wallet.key).address
  const store = join(home, '.tempo', 'wallet', 'store.json')
  writeFileSync(
    store,
    JSON.stringify({
      'tempo-cli.store': {
        state: {
          accounts: [{ address: wallet.pot.address }],
          activeAccount: 0,
          accessKeys: [
            {
              address,
              access: wallet.pot.address,
              chainId: TESTNET,
              expiry: s.expiry,
              keyType: 'secp256k1',
              privateKey: wallet.key,
              limits: [
                {
                  token: wallet.token,
                  limit: parseUnits(s.amount, decimals).toString(),
                  period: s.period,
                },
              ],
            },
          ],
          chainId: TESTNET,
        },
        version: 0,
      },
    }),
    { mode: 0o600 },
  )
  chmodSync(store, 0o600)
  const script = join(home, 'tempo')
  writeFileSync(script, `#!/bin/sh\nHOME='${home}' exec '${join(bin, 'tempo')}' "$@"\n`, {
    mode: 0o700,
  })
  chmodSync(script, 0o700)
  out({ pot: wallet.pot, key: address, tempo: script, network: 'testnet' }, [
    `The Tempo CLI at ${script} pays from "${wallet.pot.name}" with this agent's budget: ${budgetLine(s)}.`,
    `Use it with --network testnet, for example: ${script} request --network testnet <url>`,
    `For Fission: export FISSION_TEMPO=${script}`,
  ])
}

const commands: Record<string, () => Promise<void>> = {
  pair: pairCommand,
  status: statusCommand,
  pay: payCommand,
  ask: askCommand,
  fetch: fetchCommand,
  tempo: tempoCommand,
}

const run = commands[words[0] ?? '']
if (!run)
  fail(
    'Commands: pair <link>, status, pay <to> <amount>, ask <amount> --reason <text>, fetch <url>, tempo. Flags: --server <url>, --pot <id>, --json, --wait.',
  )
try {
  await run()
} catch (error) {
  // Tempo's errors can be long. The first line says what happened.
  const message =
    error instanceof AgentError
      ? error.message
      : String((error as Error)?.message ?? error).split('\n')[0]!
  fail(message, 1, error instanceof AgentError ? { code: error.code, ...error.detail } : {})
}
