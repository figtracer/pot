// The agents film: a demo pot gives an agent $5 a day, the agent pairs with
// `pot-agent`, the members approve, the agent pays by itself and the page
// shows what is left, then the agent asks for more and the members approve.
//
//   POT_AGENT_DIR=out/qa/agents/keys bun film/record.ts http://localhost:8860/?demo \
//     out/qa/agents/frames film/agents.ts
//
// The agent runs beside the browser. This module starts a small helper on
// 127.0.0.1 that runs the pot-agent commands when the page asks for them, so
// the whole film is one command. It runs only these three commands, against
// the server the film records.

const server = process.env.POT_URL ?? 'http://localhost:8860'
const helper = 8862
// Where the agent's payments go: an address with no key, as a shop would be.
const shop = '0x000000000000000000000000000000000000b07a'

/** Runs one pot-agent command and answers with what it printed. */
async function agent(args: string[]) {
  const proc = Bun.spawn(['bun', 'agent/cli.ts', ...args, '--server', server], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  return `${out}${err}`.trim()
}

Bun.serve({
  hostname: '127.0.0.1',
  port: helper,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const body = await request.text()
    const said =
      pathname === '/pair'
        ? await agent(['pair', body])
        : pathname === '/pay'
          ? await agent(['pay', shop, body, '--memo', 'film'])
          : pathname === '/ask'
            ? await agent(['ask', body, '--reason', 'rent a GPU for an hour'])
            : pathname === '/fetch'
              ? await agent(['fetch', `${server}/api/demo/fortune`])
              : 'unknown'
    return new Response(said, { headers: { 'access-control-allow-origin': '*' } })
  },
})

// The agent's terminal, drawn over the stage for the film. It shows each command the helper
// runs and what the command printed. The film records a local copy of the site, so the
// server's address shows as the public one, where the same code runs.
function terminal() {
  let el = document.getElementById('rec-term')
  if (!el) {
    el = document.createElement('div')
    el.id = 'rec-term'
    Object.assign(el.style, {
      position: 'fixed',
      left: '24px',
      top: '96px',
      width: '360px',
      maxHeight: 'calc(100vh - 230px)',
      overflow: 'hidden',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'flex-end',
      padding: '14px 16px',
      background: 'rgba(8, 8, 10, 0.84)',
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

function say(line: string, kind: 'command' | 'output') {
  const el = terminal()
  const row = document.createElement('div')
  row.textContent = kind === 'command' ? `$ ${line}` : line
  Object.assign(row.style, {
    color: kind === 'command' ? '#ffffff' : 'rgba(231, 231, 234, 0.7)',
    marginBottom: kind === 'command' ? '2px' : '10px',
  })
  el.appendChild(row)
}

/**
 * A step that asks the helper to run a command, shows the command and its output in the
 * terminal, and prints the output to the log.
 */
const run = (path: string, body: string, command: string) => ({
  js: `(async () => {
    ${terminal.toString()}
    ${say.toString()}
    say(${JSON.stringify(command)}.replace('{body}', ${body}).replaceAll(location.origin, 'https://pot.figtracer.com'), 'command')
    const said = await fetch('http://127.0.0.1:${helper}${path}', { method: 'POST', body: ${body} }).then((r) => r.text())
    say(said.replaceAll(${JSON.stringify(server)}, 'https://pot.figtracer.com'), 'output')
    return said
  })()`,
})

const agentsText = "document.querySelector('.agents-add')?.closest('.section')?.innerText ?? ''"
const scrollToAgents =
  "document.querySelector('.agents-add').closest('.section').scrollIntoView({ block: 'center', behavior: 'smooth' })"
const scrollToRequest =
  "document.querySelector('.request').scrollIntoView({ block: 'center', behavior: 'smooth' })"

export const steps = [
  {
    until: "location.pathname.startsWith('/p/') && document.querySelector('.people')",
    timeout: 120000,
  },
  // The demo's test money arrives a moment after the pot opens.
  { until: "document.querySelector('.balance')?.innerText.includes('800')", timeout: 60000 },
  { begin: true },
  { wait: 1500, say: 'pot is open' },
  { js: scrollToAgents },
  { wait: 1200 },

  { click: "document.querySelector('.agents-add')", say: 'give an agent a budget' },
  { until: "document.querySelector('.sheet .amount input')" },
  { wait: 1800 },
  { click: "document.querySelector('.sheet .button-go')", say: 'make a pairing link' },
  { until: "document.querySelector('.sheet .code')", timeout: 20000 },
  // The film records a local copy of the site. The link shows the public address, where the
  // same code runs; the agent still pairs with the local copy through --server.
  {
    js: "(() => { const walk = document.createTreeWalker(document.querySelector('.sheet'), NodeFilter.SHOW_TEXT); for (let node; (node = walk.nextNode()); ) node.nodeValue = node.nodeValue.replaceAll(location.origin, 'https://pot.figtracer.com'); return 'shown' })()",
  },
  { wait: 2500 },
  { js: "document.querySelector('.sheet .code').innerText" },

  // The agent pairs, as it would from its own terminal.
  {
    ...run(
      '/pair',
      "document.querySelector('.sheet .code').innerText.split(' ').pop()",
      'pot-agent pair {body}',
    ),
    say: 'agent pairs',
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

  { click: "document.querySelector('.approvals .button-go')", say: 'you approve the budget' },
  { speed: 2 },
  { until: "document.querySelector('.approvals-seats li[data-on=true]')", timeout: 40000 },
  { speed: 1 },
  { wait: 1200 },
  { click: "document.querySelector('.approvals-friends .chip')", say: 'bea approves' },
  { speed: 2 },
  { until: `${agentsText}.includes('left today')`, timeout: 60000 },
  { speed: 1, say: 'budget active' },
  { js: scrollToAgents },
  { wait: 2500 },
  { js: agentsText },

  // The agent pays by itself. No member is asked.
  {
    ...run('/pay', "'1.25'", `pot-agent pay ${shop.slice(0, 6)}…${shop.slice(-4)} {body}`),
    say: 'agent pays $1.25',
  },
  { until: `${agentsText}.includes('$3.7')`, timeout: 30000 },
  { wait: 3000, say: 'remaining dropped' },
  { js: agentsText },

  // It needs more, so it asks the pot.
  // It buys an answer from a paid API: the charge comes from the same budget.
  {
    ...run('/fetch', "''", 'pot-agent fetch https://pot.figtracer.com/api/demo/fortune'),
    say: 'agent buys a fortune',
  },
  { until: `${agentsText}.includes('$3.6')`, timeout: 30000 },
  { wait: 3000, say: 'remaining dropped again' },

  {
    ...run('/ask', "'20'", 'pot-agent ask {body} --reason "rent a GPU for an hour"'),
    say: 'agent asks for $20',
  },
  { until: "document.querySelector('.request')", timeout: 30000 },
  { js: scrollToRequest },
  { wait: 2500 },
  { js: "document.querySelector('.request').innerText.replace(/\\n+/g, ' | ')" },
  { click: "document.querySelector('.approvals .button-go')", say: 'you approve the ask' },
  { speed: 2 },
  { until: "document.querySelector('.approvals-seats li[data-on=true]')", timeout: 40000 },
  { speed: 1 },
  { wait: 1000 },
  { click: "document.querySelector('.approvals-friends .chip')", say: 'bea approves the ask' },
  { speed: 2 },
  { until: `${agentsText}.includes('of $20 once')`, timeout: 60000 },
  { speed: 1, say: 'boost active' },
  { js: scrollToAgents },
  { wait: 2500 },

  // Past its daily budget, the agent pays with the one-time key.
  {
    ...run('/pay', "'15'", `pot-agent pay ${shop.slice(0, 6)}…${shop.slice(-4)} {body}`),
    say: 'agent pays $15 with the boost',
  },
  { until: `${agentsText}.includes('+ $4.')`, timeout: 30000 },
  { wait: 3500, say: 'boost spent' },
  { js: agentsText },
  { wait: 1500 },
]
