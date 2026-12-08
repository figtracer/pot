// Records a scripted run of the app in a headless Chromium browser: frames
// from the screencast, each with the time it has in the finished film.
//
//   bun film/record.ts <url> <framesdir> <scenario.ts>
//
// MOBILE=1 records a phone, and WIDE=1 a wider desktop. BROWSER names the browser's binary; it must be a
// Chromium with WebGPU. PASSKEYS=1 gives the browser a virtual authenticator,
// so the app makes and uses real passkeys. encode.swift makes the film from
// the frames.

import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

type Step = {
  wait?: number
  until?: string
  timeout?: number
  click?: string
  type?: string
  js?: string
  // An async function that the recorder awaits, such as a command the scenario runs itself.
  // It gets a way to evaluate JavaScript in the page, to read the page or to draw on it.
  run?: (page: (expression: string) => Promise<unknown>) => Promise<unknown>
  speed?: number
  begin?: boolean
  // Moves the pointer without a tap: to an element, or to a point.
  move?: string
  point?: [number, number]
  say?: string
}

const [url, frameDir, scenario] = process.argv.slice(2)
const out = resolve(frameDir!)
mkdirSync(out, { recursive: true })
const { steps } = (await import(resolve(scenario!))) as { steps: Step[] }
const mobile = Boolean(process.env.MOBILE)
// WIDE=1 gives the stage more room beside the panel, for a film that draws on it.
const view = mobile
  ? { width: 390, height: 844, scale: 2 }
  : process.env.WIDE
    ? { width: 1600, height: 900, scale: 1.2 }
    : { width: 1280, height: 720, scale: 1.5 }

const port = 9400 + Math.floor(Math.random() * 300)
const proc = Bun.spawn(
  [
    process.env.BROWSER ?? '/Applications/Helium.app/Contents/MacOS/Helium',
    '--headless=new',
    `--user-data-dir=${tmpdir()}/pot-film-${Date.now()}`,
    '--enable-unsafe-webgpu',
    '--hide-scrollbars',
    `--force-device-scale-factor=${view.scale}`,
    `--window-size=${view.width},${view.height}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { stdout: 'ignore', stderr: 'ignore' },
)
await Bun.sleep(2500)
const targets = (await (await fetch(`http://localhost:${port}/json`)).json()) as any[]
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))

let id = 0
const pending = new Map<number, (v: any) => void>()
const errs: string[] = []
const frames: { file: string; t: number }[] = []
const writes: Promise<unknown>[] = []
ws.onmessage = (m) => {
  const d = JSON.parse(m.data as string)
  if (d.method === 'Page.screencastFrame') {
    const file = `f-${String(frames.length).padStart(6, '0')}.jpg`
    frames.push({ file, t: d.params.metadata.timestamp })
    writes.push(Bun.write(`${out}/${file}`, Buffer.from(d.params.data, 'base64')))
    ws.send(
      JSON.stringify({
        id: ++id,
        method: 'Page.screencastFrameAck',
        params: { sessionId: d.params.sessionId },
      }),
    )
    return
  }
  if (d.method === 'Runtime.exceptionThrown')
    errs.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text)
  if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error')
    errs.push(d.params.args.map((a: any) => a.value ?? a.description).join(' '))
  pending.get(d.id)?.(d.result)
}
const send = (method: string, params = {}) =>
  new Promise<any>((r) => {
    pending.set(++id, r)
    ws.send(JSON.stringify({ id, method, params }))
  })
const run = async (expression: string) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r?.exceptionDetails)
    console.log('threw', r.exceptionDetails.exception?.description?.slice(0, 300))
  return r?.result?.value
}

// The pointer the video shows. The real page has none in a headless browser.
const pointer = `(() => {
  const start = () => {
    if (document.getElementById('rec-pointer')) return
    const el = document.createElement('div')
    el.id = 'rec-pointer'
    el.innerHTML = ${JSON.stringify(
      mobile
        ? '<i style="display:block;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;background:rgba(255,255,255,.38);border:1.5px solid rgba(255,255,255,.9);box-shadow:0 2px 10px rgba(0,0,0,.35)"></i>'
        : '<svg width="22" height="30" viewBox="0 0 22 30" style="display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,.5))"><path d="M2 2v22l5.6-5.2 3.7 8.6 3.6-1.6-3.7-8.4H19z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>',
    )}
    el.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;will-change:transform;opacity:${mobile ? 0 : 1};transition:${mobile ? '' : 'transform .55s cubic-bezier(.3,.7,.2,1),'}opacity .25s'
    const at = window.__recAt ?? { x: innerWidth * 0.42, y: innerHeight * 0.62 }
    el.style.transform = 'translate(' + at.x + 'px,' + at.y + 'px)'
    document.documentElement.appendChild(el)
    const ring = document.createElement('div')
    ring.id = 'rec-ring'
    ring.style.cssText = 'position:fixed;left:0;top:0;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:2px solid rgba(255,255,255,.95);z-index:2147483646;pointer-events:none;opacity:0'
    document.documentElement.appendChild(ring)
  }
  window.__recMove = (x, y) => {
    start()
    window.__recAt = { x, y }
    const el = document.getElementById('rec-pointer')
    el.style.opacity = 1
    el.style.transform = 'translate(' + x + 'px,' + y + 'px)'
  }
  window.__recTap = () => {
    const { x, y } = window.__recAt
    const ring = document.getElementById('rec-ring')
    ring.style.left = x + 'px'
    ring.style.top = y + 'px'
    ring.animate(
      [
        { opacity: 0.95, transform: 'scale(.35)' },
        { opacity: 0, transform: 'scale(1.25)' },
      ],
      { duration: 420, easing: 'ease-out' },
    )
    ${mobile ? "setTimeout(() => (document.getElementById('rec-pointer').style.opacity = 0), 500)" : ''}
  }
  if (document.documentElement) addEventListener('DOMContentLoaded', start)
})()`

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: view.width,
  height: view.height,
  deviceScaleFactor: 0,
  mobile,
})
if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true })
if (process.env.PASSKEYS) {
  // An authenticator inside the browser: it answers every passkey prompt by itself.
  await send('WebAuthn.enable')
  await send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
}
await send('Page.addScriptToEvaluateOnNewDocument', { source: pointer })
await send('Page.navigate', { url })

// Where an element is, as the centre of its box.
const centre = (expression: string) =>
  run(`(() => {
    const el = ${expression}
    if (!el) return null
    const box = el.getBoundingClientRect()
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
  })()`) as Promise<{ x: number; y: number } | null>

const tap = async ({ x, y }: { x: number; y: number }) => {
  await run('window.__recTap()')
  if (mobile) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await Bun.sleep(60)
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    return
  }
  const press = { x, y, button: 'left', clickCount: 1 }
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...press })
  await Bun.sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...press })
}

const speeds: { t: number; speed: number }[] = [{ t: 0, speed: 1 }]
const now = () => Date.now() / 1000
let began = 0

for (const step of steps) {
  if (step.say) console.log(`${(now() - began).toFixed(1)}s`, step.say)
  if (step.wait) await Bun.sleep(step.wait)
  if (step.until) {
    const limit = Date.now() + (step.timeout ?? 30000)
    while (!(await run(`Boolean(${step.until})`))) {
      if (Date.now() > limit) {
        console.log('gave up on', step.until)
        break
      }
      await Bun.sleep(80)
    }
  }
  if (step.js) {
    const value = await run(step.js)
    if (value !== undefined) console.log(' →', String(value).slice(0, 300))
  }
  if (step.run) {
    const value = await step.run(run)
    if (value !== undefined) console.log(' →', String(value).slice(0, 300))
  }
  if (step.speed) speeds.push({ t: now(), speed: step.speed })
  if (step.move || step.point) {
    const at = step.point ? { x: step.point[0], y: step.point[1] } : await centre(step.move!)
    if (at) {
      await run(`window.__recMove(${at.x}, ${at.y})`)
      if (!mobile) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y })
      await Bun.sleep(600)
    }
  }
  if (step.click) {
    await run(`(${step.click})?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })`)
    let at = await centre(step.click)
    if (!at) {
      console.log('nothing to click:', step.click)
      continue
    }
    await run(`window.__recMove(${at.x}, ${at.y})`)
    if (!mobile) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y })
    await Bun.sleep(mobile ? 380 : 700)
    const settled = await centre(step.click)
    if (settled && Math.hypot(settled.x - at.x, settled.y - at.y) > 2) {
      at = settled
      await run(`window.__recMove(${at.x}, ${at.y})`)
      await Bun.sleep(350)
    }
    await tap(at)
  }
  if (step.type)
    for (const ch of step.type) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch })
      await Bun.sleep(90)
    }
  if (step.begin) {
    began = now()
    await send('Page.startScreencast', { format: 'jpeg', quality: 93, everyNthFrame: 1 })
  }
}

await send('Page.stopScreencast')
await Promise.all(writes)

// Source time to film time: each stretch plays at its own speed.
speeds[0]!.t = began
const film = (t: number) => {
  let at = 0
  for (let i = 0; i < speeds.length; i++) {
    const from = speeds[i]!.t
    const to = Math.min(t, speeds[i + 1]?.t ?? Infinity)
    if (to > from) at += (to - from) / speeds[i]!.speed
  }
  return at
}
const first = frames[0]?.t ?? began
const list = frames.map((f) => ({ file: f.file, at: Number((film(f.t) - film(first)).toFixed(4)) }))
await Bun.write(`${out}/frames.json`, JSON.stringify(list))
const span = frames.length ? frames.at(-1)!.t - first : 0
console.log(
  `frames ${frames.length}, source ${span.toFixed(1)}s (${(frames.length / (span || 1)).toFixed(1)} fps), film ${list.at(-1)?.at ?? 0}s`,
)
console.log('errors', JSON.stringify(errs).slice(0, 800))
proc.kill()
process.exit(0)
