// The crossover film: a pot gives an AI agent $1 a day, and the agent spends it
// through two other tools that pay with the Tempo CLI, Glue and Fission. Then
// it asks the pot for $0.50 once and both members approve.
//
//   POT_KEYS=<keys.json> POT_AGENT_DIR=<dir> WIDE=1 bun film/record.ts <server>/p/<pot id> \
//     <framesdir> film/crossover.ts
//
// The pot is made beforehand with `spike/mainnet-pot.ts create`, and the file it
// writes holds both members' keys. The film puts them in the browser, so the
// recorded page acts as both members.
//
// The agent's commands run in this process, not in the page: the page is the
// live site on https, and a browser does not let such a page call a helper on
// 127.0.0.1. Each command is a `run` step that the recorder awaits, and the
// step draws the command and what it printed in a terminal over the page.
//
// CROSSOVER_REAL=1 runs the real paid steps, on Tempo mainnet: a Glue refuel to
// Base of GLUE_AMOUNT (default 0.30) OUSD with the fixed Idempotency-Key
// GLUE_KEY. Without it, the refuel is a stand-in that buys the server's demo
// fortune, which needs a testnet server with an MPP_SECRET_KEY.
//
// Judge0, which Fission pays, charges USDC.e, and an agent's key spends only
// the token of its limit: Tempo refuses a key with no limit in a token, and a
// swap counts against the limit of the token it sells. So the budget in OUSD
// cannot pay Fission. CROSSOVER_FISSION=1 adds the way that works: the agent
// buys 0.03 USDC.e on Tempo's exchange with its OUSD budget, the members give
// a second budget of $0.05 a day in USDC.e, for Fission alone, and Fission pays
// with that one. On testnet alphaUSD stands in for USDC.e, and a route in this
// process that charges 0.006 like Judge0 stands in for Fission. Without
// CROSSOVER_FISSION=1, a testnet film buys a second fortune in its place, and
// a mainnet film has no Fission step. Every command and its whole output are
// appended to CROSSOVER_LOG.

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Mppx, Store, tempo as tempoMethod } from 'mppx/server'
import { injectScript, load } from '../spike/mainnet-pot'

const keysFile = process.env.POT_KEYS
if (!keysFile) throw new Error('Set POT_KEYS to the key file that spike/mainnet-pot.ts wrote.')
const saved = load(keysFile)
if (!saved.pot?.address) throw new Error('The key file has no sealed pot.')
const pot = { ...saved.pot, address: saved.pot.address }
const server = (process.env.POT_URL ?? saved.server).replace(/\/$/, '')
const real = process.env.CROSSOVER_REAL === '1'
const fission = process.env.CROSSOVER_FISSION === '1'
const network = real ? 'mainnet' : saved.network

// The paid steps only run on the network they are for.
if (real && saved.network !== 'mainnet')
  throw new Error('CROSSOVER_REAL=1 is for a mainnet pot. This key file is for testnet.')

const root = resolve(import.meta.dir, '..')
const scratch = join(root, 'out', 'qa', 'crossover')
if (!process.env.POT_AGENT_DIR)
  throw new Error('Set POT_AGENT_DIR, so the agent keeps its keys apart.')
// The agent's commands get the whole path, so what they print can be shortened below.
const agentDir = resolve(process.env.POT_AGENT_DIR)
const log = process.env.CROSSOVER_LOG ?? join(scratch, 'commands.log')

// Glue's terms, measured with a free dry run on 8 December 2026: the smallest refuel to Base
// is 0.04 OUSD, and 0.01 of each order is a reserve that comes back less fees.
const ousd = '0x20c0000000000000000000006a37da5c996874be'
const glueAmount = process.env.GLUE_AMOUNT ?? '0.30'
const glueKey = process.env.GLUE_KEY ?? ''
const recipient = process.env.GLUE_RECIPIENT ?? '0x5527A333A09FF1F6310920ec06fD37dbef8f2d82'
// The approved plan caps the refuel at $0.40. The Tempo CLI refuses to pay above --max-spend.
const glueCap = '0.40'
if (real && !/^[A-Za-z0-9_-]{16,128}$/.test(glueKey))
  throw new Error(
    'Set GLUE_KEY to the fixed Idempotency-Key of this order (16-128 letters, digits, _ or -).',
  )
if (real && !(Number(glueAmount) >= 0.04 && Number(glueAmount) <= Number(glueCap)))
  throw new Error(`GLUE_AMOUNT must be between 0.04 and ${glueCap}.`)

// Fission keeps its own ledger and results here, apart from the user's own Fission home.
const fissionHome = process.env.FISSION_HOME ?? join(scratch, 'fission-home')
const task = join(scratch, 'task')
mkdirSync(task, { recursive: true, mode: 0o700 })
if (!existsSync(join(task, 'hello.py')))
  writeFileSync(
    join(task, 'hello.py'),
    'print("Hello from a pot on Tempo: paid by an agent, approved by its members.")\n',
  )
if (!existsSync(join(task, 'task.json')))
  writeFileSync(
    join(task, 'task.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      execution: {
        provider: 'judge0',
        source: 'hello.py',
        language: 71,
        cpuSeconds: 1,
        wallSeconds: 3,
        memoryKiB: 128000,
      },
    })}\n`,
  )

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`

// Paths show as they would on an agent's own computer.
const tidy = (text: string) =>
  text
    .replaceAll(agentDir, '~/.pot-agent')
    .replaceAll(fissionHome, '~/.fission')
    .replaceAll(homedir(), '~')

/** Runs a command and answers with all it printed. It never throws: a failure shows on screen. */
async function sh(args: string[], env: Record<string, string> = {}, cwd = root) {
  const proc = Bun.spawn(args, {
    cwd,
    env: { ...process.env, POT_AGENT_DIR: agentDir, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const code = await proc.exited
  appendFileSync(
    log,
    `\n$ ${args.join(' ')}\n# ${new Date().toISOString()} exit ${code}\n${out}${err ? `\n[stderr]\n${err}` : ''}\n`,
  )
  return { out: out.trim(), err: err.trim(), code }
}

/** Runs pot-agent. Each agent identity keeps its keys in its own folder. */
const agent = (args: string[], dir = agentDir) =>
  sh(['bun', join(root, 'agent', 'cli.ts'), ...args, '--server', server], { POT_AGENT_DIR: dir })

// The agent's terminal, drawn over the stage for the film. These functions run in the page.
function terminal() {
  let el = document.getElementById('rec-term')
  if (!el) {
    el = document.createElement('div')
    el.id = 'rec-term'
    Object.assign(el.style, {
      position: 'fixed',
      left: '24px',
      top: '96px',
      width: '380px',
      maxHeight: 'calc(100vh - 200px)',
      overflow: 'hidden',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'flex-end',
      padding: '14px 16px',
      background: 'rgba(8, 8, 10, 0.86)',
      border: '1px solid rgba(255, 255, 255, 0.14)',
      font: '12px/1.6 "Geist Mono", ui-monospace, monospace',
      color: '#e7e7ea',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      zIndex: '4',
      pointerEvents: 'none',
    })
    const head = document.createElement('div')
    head.textContent = 'AGENT · TERMINAL'
    Object.assign(head.style, {
      color: 'rgba(231, 231, 234, 0.45)',
      fontSize: '10.5px',
      letterSpacing: '0.1em',
      marginBottom: '8px',
    })
    el.appendChild(head)
    document.documentElement.appendChild(el)
  }
  return el
}

function say(line: string, kind: 'command' | 'output' | 'wait') {
  document.getElementById('rec-wait')?.remove()
  const el = terminal()
  const row = document.createElement('div')
  if (kind === 'wait') row.id = 'rec-wait'
  row.textContent = kind === 'command' ? `$ ${line}` : line
  Object.assign(row.style, {
    color: kind === 'command' ? '#ffffff' : 'rgba(231, 231, 234, 0.7)',
    marginBottom: kind === 'command' ? '2px' : '10px',
  })
  el.appendChild(row)
}

type Page = (expression: string) => Promise<unknown>

const draw = (page: Page, line: string, kind: 'command' | 'output' | 'wait') =>
  page(`(() => {
    ${terminal.toString()}
    ${say.toString()}
    say(${JSON.stringify(line)}, ${JSON.stringify(kind)})
  })()`)

/**
 * A step that shows a command, runs it here, and shows what it printed. `show` turns the raw
 * output into the lines the film shows; the log keeps all of it.
 */
const command = (
  shown: string | ((page: Page) => Promise<string>),
  exec: (page: Page) => Promise<{ out: string; err: string; code: number }>,
  show: (r: { out: string; err: string; code: number }) => string = (r) =>
    [r.err, r.out].filter(Boolean).join('\n'),
) => ({
  run: async (page: Page) => {
    const line = typeof shown === 'string' ? shown : await shown(page)
    // What the agent has left before the command, so the next step can wait for it to drop.
    await page(`window.__recLeft = ${agentsText}`)
    await draw(page, tidy(line), 'command')
    await draw(page, '…', 'wait')
    const result = await exec(page)
    // A whole hash does not fit the terminal's width. The log keeps it.
    const said = tidy(show(result) || `(exit ${result.code})`).replace(
      /0x[0-9a-fA-F]{64}/g,
      (hash) => `${hash.slice(0, 10)}…${hash.slice(-6)}`,
    )
    await draw(page, said, 'output')
    return `${result.code} ${show(result)}`
  },
})

/** The text of a JSON answer, or the raw text when it is not JSON. */
function parsed(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const agentsText = "(document.querySelector('.agents-add')?.closest('.section')?.innerText ?? '')"
const scrollToAgents =
  "document.querySelector('.agents-add').closest('.section').scrollIntoView({ block: 'center', behavior: 'smooth' })"
const scrollToRequest =
  "document.querySelector('.request').scrollIntoView({ block: 'center', behavior: 'smooth' })"
const leftDropped = `${agentsText} !== window.__recLeft && ${agentsText}.includes('left today')`

// The Tempo CLI scripts that `pot-agent tempo` writes, for the OUSD budget and for the
// USDC.e one. Each is found after its step runs.
const scripts = { main: '', fission: '' }
const scriptPath = (dir: string) => join(dir, 'tempo', pot.id, 'tempo')

const tempoStep = (which: keyof typeof scripts, dir: string) =>
  command(
    'pot-agent tempo',
    async () => {
      const r = await agent(['tempo'], dir)
      scripts[which] = /FISSION_TEMPO=(\S+)/.exec(r.out)?.[1] ?? ''
      if (!scripts[which]) r.err = `${r.err}\nNo Tempo CLI script was written.`.trim()
      return r
    },
    // The first line says what it made, and the last how Fission uses it.
    (r) => {
      const lines = r.out.split('\n')
      return scripts[which]
        ? [lines[0], lines.at(-1)].join('\n')
        : [r.err, r.out].filter(Boolean).join('\n')
    },
  )

const noScript = { out: '', err: 'No Tempo CLI script: pot-agent tempo failed.', code: 1 }

const glueBody = JSON.stringify({
  sender: pot.address,
  recipient,
  chainId: 8453,
  amount: glueAmount,
  token: ousd,
})

const glueStep = command(
  `${tidy(scriptPath(agentDir))} request --network mainnet -X POST -H 'Idempotency-Key: ${glueKey}' --json '${glueBody.replace(pot.address, short(pot.address)).replace(recipient, short(recipient)).replace(ousd, 'OUSD')}' https://glue.figtracer.com/api/refuel`,
  async () => {
    if (!scripts.main) return noScript
    return sh(
      [
        scripts.main,
        'request',
        '--network',
        'mainnet',
        '--payment-intent',
        'charge',
        '--payment-token',
        ousd,
        '--max-spend',
        glueCap,
        '--retries',
        '0',
        '-m',
        '120',
        '-X',
        'POST',
        '-H',
        `Idempotency-Key: ${glueKey}`,
        '--json',
        glueBody,
        'https://glue.figtracer.com/api/refuel',
      ],
      // The pot holds OUSD, which Glue takes as it is. No swap is ever needed here.
      { TEMPO_FUNDING: 'off' },
    )
  },
  (r) => {
    const order = parsed(r.out)
    if (!order?.status) return [r.err, r.out].filter(Boolean).join('\n').slice(0, 600)
    return [
      ...r.err.split('\n').filter((line) => line.startsWith('Paid')),
      `status: ${order.status}`,
      order.expectedEth
        ? `≈ ${Number(order.expectedEth).toFixed(6)} ETH to ${short(recipient)} on Base`
        : '',
      order.paymentHash ? `payment ${short(order.paymentHash)}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
)

// The second budget, for Fission: its token, and the agent identity that holds its key.
const fissionDir = `${agentDir}-fission`
const second = real
  ? { token: '0x20c000000000000000000000b9537d11c60e8b50', symbol: 'USDC.e' }
  : { token: '0x20c0000000000000000000000000000000000001', symbol: 'alphaUSD' }
// What the agent buys: Judge0's 0.006 and its fee, and the fee of the second budget's
// approval, which the pot pays in that budget's token.
const swapAmount = '0.03'

// The lines of the Tempo CLI's answer that say what happened.
const gist = (r: { out: string; err: string }) =>
  [r.err, r.out]
    .join('\n')
    .split('\n')
    .filter((line) =>
      /^(status|amount_in|amount_out|code|message|tx_hash|hash|explorer)\b/.test(line),
    )
    .join('\n') || [r.err, r.out].filter(Boolean).join('\n').slice(0, 400)

const swapStep = command(
  `${tidy(scriptPath(agentDir))} wallet swap ${swapAmount} OUSD ${second.symbol} --network ${network} --yes`,
  async () => {
    if (!scripts.main) return noScript
    return sh([
      scripts.main,
      'wallet',
      'swap',
      swapAmount,
      ousd,
      second.token,
      '--network',
      network,
      '--yes',
    ])
  },
  gist,
)

const fissionStep = command(
  `FISSION_TEMPO=${tidy(scriptPath(fissionDir))} fission run hello --from task.json --budget 0.05 --approve`,
  async () => {
    if (!scripts.fission) return noScript
    return sh(
      ['fission', 'run', 'hello', '--from', 'task.json', '--budget', '0.05', '--approve'],
      // The pot holds the USDC.e that the agent bought, so the CLI never swaps here.
      { FISSION_TEMPO: scripts.fission, FISSION_HOME: fissionHome, TEMPO_FUNDING: 'off' },
      task,
    )
  },
  (r) => {
    const job = parsed(r.out)
    if (!job?.outcome) return [r.err, r.out].filter(Boolean).join('\n').slice(0, 600)
    return [
      `${job.outcome} on Judge0`,
      job.result?.stdout ? `stdout: ${String(job.result.stdout).trim()}` : '',
      job.cost?.quote ? `paid ${job.cost.quote} USDC.e` : '',
    ]
      .filter(Boolean)
      .join('\n')
  },
)

// On testnet, a route here charges what Judge0 charges, in the second budget's token. The
// Tempo CLI pays it the way Fission would.
const probePort = 8893
const probeStep = command(
  `${tidy(scriptPath(fissionDir))} request --network testnet --payment-token ${second.symbol} http://127.0.0.1:${probePort}/   # stands in for Fission`,
  async () => {
    if (!scripts.fission) return noScript
    return sh(
      [
        scripts.fission,
        'request',
        '--network',
        'testnet',
        '--payment-intent',
        'charge',
        '--payment-token',
        second.token,
        '--max-spend',
        '0.05',
        '--retries',
        '0',
        `http://127.0.0.1:${probePort}/`,
      ],
      { TEMPO_FUNDING: 'off' },
    )
  },
)
if (!real && fission) {
  const probe = Mppx.create({
    methods: [
      tempoMethod.charge({
        recipient: '0x000000000000000000000000000000000000b07a',
        testnet: true,
        currencies: [second.token as `0x${string}`],
        store: Store.memory(),
      }),
    ],
    secretKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
  })
  Bun.serve({
    hostname: '127.0.0.1',
    port: probePort,
    async fetch(request) {
      const result = await probe.charge({ amount: '0.006', description: 'Judge0 stand-in' })(
        request,
      )
      if (result.status === 402) return result.challenge
      return result.withReceipt(Response.json({ stdout: 'Hello from a pot on Tempo.' }))
    },
  })
}

// On testnet, a paid step can also buy the server's demo fortune through the OUSD budget.
const fortune = (why: string) =>
  command(`pot-agent fetch ${server}/api/demo/fortune   # ${why}`, () =>
    agent(['fetch', `${server}/api/demo/fortune`]),
  )

const ask = command('pot-agent ask 0.5 --reason "one more refuel on Base"', () =>
  agent(['ask', '0.5', '--reason', 'one more refuel on Base']),
)

/** The members open a budget, the agent identity in `dir` pairs, and both members approve. */
function budget(o: { amount: string; symbol: string; name: string; dir: string; active: string }) {
  const pick = (label: string) =>
    `[...document.querySelectorAll('.sheet .picks button')].find((b) => b.textContent.trim() === '${label}')`
  const link = "document.querySelector('.sheet .code').innerText.split(' ').pop()"
  return [
    { js: scrollToAgents },
    { wait: 1200 },
    {
      click: "document.querySelector('.agents-add')",
      say: `give ${o.name} $${o.amount} a day in ${o.symbol}`,
    },
    { until: "document.querySelector('.sheet .amount input')" },
    { wait: 900 },
    { js: "document.querySelector('.sheet .amount input').select()" },
    { type: o.amount },
    { wait: 500 },
    { click: pick(o.symbol) },
    { click: pick('7 days') },
    ...(o.name === 'Claude'
      ? []
      : [
          { js: "[...document.querySelectorAll('.sheet .field input')][0].select()" },
          { type: o.name },
        ]),
    { wait: 1200 },
    { js: "document.querySelector('.sheet .fine').innerText" },
    { click: "document.querySelector('.sheet .button-go')", say: 'make a pairing link' },
    { until: "document.querySelector('.sheet .code')", timeout: 20000 },
    { wait: 2500 },

    // The agent pairs from its own terminal, with the link the page shows.
    {
      ...command(
        async (page) => `pot-agent pair ${await page(link)}`,
        async (page) => agent(['pair', String(await page(link))], o.dir),
      ),
      say: `${o.name} pairs`,
    },
    {
      until:
        "[...document.querySelectorAll('.sheet .button-go')].some((b) => b.innerText.toLowerCase() === 'see the request')",
      timeout: 30000,
    },
    { wait: 2500, say: 'paired' },
    { click: "document.querySelector('.sheet .button-go')" },
    { wait: 800 },
    { js: scrollToRequest },
    { wait: 2000 },
    { js: "document.querySelector('.request').innerText.replace(/\\n+/g, ' | ')" },

    { click: "document.querySelector('.approvals .button-go')", say: 'Ana approves the budget' },
    { speed: 2 },
    { until: "document.querySelector('.approvals-seats li[data-on=true]')", timeout: 40000 },
    { speed: 1 },
    { wait: 1200 },
    {
      click: "document.querySelector('.approvals-friends .chip')",
      say: 'Bea approves the budget',
    },
    { speed: 2 },
    { until: o.active, timeout: 90000 },
    { speed: 1, say: 'budget active' },
    { js: scrollToAgents },
    { wait: 2500 },
    { js: agentsText },
  ]
}

/** A paid command, then a wait until what the agents have left drops on the page. */
const paid = (step: object, said: string) => [
  // The film runs fast while the command waits for Tempo, and then slower until the page shows it.
  { speed: 4 },
  { ...step, say: said },
  { speed: 2 },
  { until: leftDropped, timeout: 60000 },
  { speed: 1 },
  { wait: 3000, say: 'remaining dropped' },
  { js: agentsText },
]

export const steps = [
  // The keys go in before the pot's page reads them, then the page loads again with them.
  {
    until: "document.readyState === 'complete'",
    timeout: 60000,
  },
  {
    js: `(() => { ${injectScript(saved)}; setTimeout(() => location.reload(), 100); return 'keys in the browser' })()`,
  },
  { wait: 2000 },
  {
    until: "location.pathname.startsWith('/p/') && document.querySelector('.people')",
    timeout: 120000,
  },
  // The pot's money shows a moment after the page opens.
  {
    until: "/[1-9]/.test(document.querySelector('.balance')?.innerText ?? '')",
    timeout: 60000,
  },
  { begin: true },
  { wait: 2000, say: `pot ${pot.id} is open on ${network}` },
  { js: "document.querySelector('.balance').innerText" },

  ...budget({
    amount: '1',
    symbol: 'OUSD',
    name: 'Claude',
    dir: agentDir,
    active: `${agentsText}.includes('left today')`,
  }),

  // A Tempo CLI that pays from the pot, held to the same budget.
  { ...tempoStep('main', agentDir), say: 'pot-agent tempo' },
  { wait: 2500 },

  // Glue: gas on Base, paid from the pot.
  ...(real
    ? paid(glueStep, `Glue refuel of ${glueAmount} OUSD`)
    : paid(fortune('stands in for Glue'), 'stand-in for Glue')),

  // Fission: a code job on Judge0, paid in USDC.e through a second budget.
  ...(fission
    ? [
        ...paid(swapStep, `agent buys ${swapAmount} ${second.symbol}`),
        ...budget({
          amount: '0.05',
          symbol: second.symbol,
          name: 'Fission',
          dir: fissionDir,
          active: `/Fission\\n[^\\n]*left today/.test(${agentsText})`,
        }),
        { ...tempoStep('fission', fissionDir), say: 'pot-agent tempo for Fission' },
        { wait: 2500 },
        ...paid(real ? fissionStep : probeStep, 'Fission code job'),
      ]
    : real
      ? []
      : paid(fortune('stands in for Fission'), 'stand-in for Fission')),

  // It needs more, so it asks the pot once.
  { ...ask, say: 'agent asks for $0.50' },
  { until: "document.querySelector('.request')", timeout: 30000 },
  { js: scrollToRequest },
  { wait: 2500 },
  { js: "document.querySelector('.request').innerText.replace(/\\n+/g, ' | ')" },
  { click: "document.querySelector('.approvals .button-go')", say: 'Ana approves the ask' },
  { speed: 2 },
  { until: "document.querySelector('.approvals-seats li[data-on=true]')", timeout: 40000 },
  { speed: 1 },
  { wait: 1000 },
  { click: "document.querySelector('.approvals-friends .chip')", say: 'Bea approves the ask' },
  { speed: 2 },
  { until: `${agentsText}.includes('of $0.50 once')`, timeout: 90000 },
  { speed: 1, say: 'one-time key active' },
  { js: scrollToAgents },
  // The pointer moves off the agents' lines, so the last frames show them whole.
  { point: [1180, 840] },
  { wait: 3500 },
  { js: agentsText },
  { wait: 1500 },
]
