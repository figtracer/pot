// The pot's sounds, made with the Web Audio API so no audio file is needed.
// A browser lets a page play sound only after a tap or a key press, so the
// audio context starts on the first one.

const store = 'pot:muted'

let context: AudioContext | null = null
let master: GainNode | null = null
let noise: AudioBuffer | null = null
let muted = false
try {
  muted = localStorage.getItem(store) === '1'
} catch {
  // Storage can be blocked. Sound then starts on.
}

function start() {
  if (context) return void context.resume()
  const Audio =
    window.AudioContext ??
    (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Audio) return
  context = new Audio()
  master = context.createGain()
  master.gain.value = muted ? 0 : 0.5
  // A gentle limiter, so a shatter with many shards does not clip.
  const limiter = context.createDynamicsCompressor()
  limiter.threshold.value = -14
  limiter.ratio.value = 8
  master.connect(limiter).connect(context.destination)
  noise = context.createBuffer(1, context.sampleRate, context.sampleRate)
  const data = noise.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1
}

if (typeof window !== 'undefined') {
  addEventListener('pointerdown', start, { passive: true })
  addEventListener('keydown', start, { passive: true })
}

export const isMuted = () => muted

export function setMuted(next: boolean) {
  muted = next
  try {
    localStorage.setItem(store, next ? '1' : '0')
  } catch {
    // The choice then lasts for this visit only.
  }
  if (master && context) master.gain.setTargetAtTime(next ? 0 : 0.5, context.currentTime, 0.03)
}

/** A sine that rings and dies away, the building block of ceramic and metal. */
function ring(frequency: number, at: number, length: number, level: number) {
  if (!context || !master) return
  const oscillator = context.createOscillator()
  const gain = context.createGain()
  oscillator.frequency.value = frequency
  gain.gain.setValueAtTime(0, at)
  gain.gain.linearRampToValueAtTime(level, at + 0.002)
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length)
  oscillator.connect(gain).connect(master)
  oscillator.start(at)
  oscillator.stop(at + length + 0.02)
}

/** A burst of filtered noise: the body of a knock, a crack or a crash. */
function burst(
  at: number,
  length: number,
  level: number,
  type: BiquadFilterType,
  from: number,
  to = from,
) {
  if (!context || !master || !noise) return
  const source = context.createBufferSource()
  const filter = context.createBiquadFilter()
  const gain = context.createGain()
  source.buffer = noise
  source.loop = true
  filter.type = type
  filter.frequency.setValueAtTime(from, at)
  filter.frequency.exponentialRampToValueAtTime(to, at + length)
  gain.gain.setValueAtTime(level, at)
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length)
  source.connect(filter).connect(gain).connect(master)
  source.start(at, Math.random() * 0.5)
  source.stop(at + length + 0.02)
}

const now = () => context?.currentTime ?? 0
const vary = (value: number, spread: number) => value * (1 + (Math.random() - 0.5) * spread)

/** A knuckle on glazed ceramic: a dull thud and a short, high ring. */
export function knock(strength = 0.6) {
  const t = now()
  const pitch = vary(620, 0.12)
  burst(t, 0.07, 0.5 * strength, 'lowpass', 900, 200)
  // A pot rings at uneven intervals, unlike a string.
  ring(pitch, t, 0.22, 0.32 * strength)
  ring(pitch * 2.76, t, 0.12, 0.14 * strength)
  ring(pitch * 5.4, t, 0.06, 0.06 * strength)
}

/** Hairline cracks running through the glaze: a few dry ticks. */
export function crack(amount = 1) {
  const t = now()
  const ticks = Math.round(4 + amount * 7)
  for (let i = 0; i < ticks; i++) {
    const at = t + Math.random() * 0.32 * (0.5 + amount)
    burst(at, 0.012 + Math.random() * 0.02, 0.22, 'highpass', vary(3800, 0.6))
  }
}

/** One coin landing on others. */
export function clink(delay = 0, level = 0.12) {
  const t = now() + delay
  const pitch = vary(4300, 0.25)
  ring(pitch, t, 0.16, level)
  ring(pitch * 1.48, t, 0.11, level * 0.6)
  ring(pitch * 2.9, t, 0.05, level * 0.3)
}

/** Several coins moving at once, as when the pot is knocked or coins pour in. */
export function coins(count: number, over: number, level = 0.1) {
  for (let i = 0; i < Math.min(count, 40); i++) clink(Math.random() * over, vary(level, 0.6))
}

/** The pot breaking: a crash, then shards ringing as they land. */
export function shatter() {
  const t = now()
  burst(t, 0.5, 0.85, 'lowpass', 7000, 250)
  burst(t, 0.16, 0.5, 'highpass', 2500)
  for (let i = 0; i < 26; i++) {
    const at = t + Math.random() ** 1.6 * 1.1
    const pitch = vary(1500, 1.2)
    ring(pitch, at, 0.12 + Math.random() * 0.25, 0.13)
    ring(pitch * 2.76, at, 0.09, 0.05)
  }
  coins(18, 1.4, 0.09)
}

/** Coins leaving for the payee: a soft rush of air and a rising run of clinks. */
export function payOut(count: number) {
  const t = now()
  burst(t, 0.7, 0.16, 'bandpass', 500, 2600)
  for (let i = 0; i < Math.min(count, 10); i++) {
    const at = t + 0.08 + i * 0.09
    ring(3200 * 1.06 ** i, at, 0.2, 0.09)
  }
}

/** The repair: shards closing with soft ticks, then a soft chord as the pot is whole again. */
export function mend(seconds: number) {
  const t = now()
  for (let i = 0; i < 16; i++) {
    const at = t + (i / 16) * seconds * 0.9 + Math.random() * 0.05
    ring(vary(900 + i * 60, 0.2), at, 0.09, 0.07)
  }
  const done = t + seconds
  for (const [interval, level] of [
    [1, 0.11],
    [1.5, 0.08],
    [2, 0.07],
    [2.52, 0.05],
    [4, 0.025],
  ] as const) {
    ring(392 * interval, done, 1.8, level)
  }
  burst(done, 0.9, 0.05, 'highpass', 7000)
}
