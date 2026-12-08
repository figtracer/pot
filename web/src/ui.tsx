// The parts of the interface: one panel beside the pot (under it on a
// phone), and a sheet that slides up when something needs typing.

import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactNode,
  useEffect,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { type Glaze, glazes } from '../../shared/money'
import { type Known, known } from './api'
import { isMuted, setMuted } from './sound'

const band = (color: string | undefined) =>
  glazes[(color ?? 'cream') as Glaze]?.band ?? glazes.cream.band

/** The page: the pot's stage with a small bar over it, and the panel. */
export function Page({
  children,
  onHome,
  color,
  stage,
}: {
  children: ReactNode
  onHome?: () => void
  color?: string
  // What lies over the 3D pot, outside the panel.
  stage?: ReactNode
}) {
  const [muted, setMutedState] = useState(isMuted())
  return (
    <div className="app" style={{ '--accent': band(color) } as CSSProperties}>
      <header className="bar">
        <button className="brand" onClick={onHome}>
          pot
        </button>
        <button
          className="sound"
          aria-pressed={!muted}
          aria-label={muted ? 'Sound is off' : 'Sound is on'}
          title={muted ? 'Turn the sound on' : 'Turn the sound off'}
          onClick={() => {
            setMuted(!muted)
            setMutedState(!muted)
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden>
            <path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" />
            {muted ? (
              <path d="M16 9.5l5 5m0-5l-5 5" />
            ) : (
              <path d="M15.5 9.2a4 4 0 0 1 0 5.6M18 6.8a7.5 7.5 0 0 1 0 10.4" />
            )}
          </svg>
        </button>
      </header>
      {stage}
      <main className="panel">{children}</main>
    </div>
  )
}

/** The pots this browser knows, as tabs. The way to have several pots. */
export function Switcher({ current, go }: { current?: string; go: (path: string) => void }) {
  const pots = known()
  if (!pots.length) return null
  return (
    <nav className="switcher" aria-label="Your pots">
      {pots.map((pot: Known) => (
        <button
          key={pot.id}
          className="tabpot"
          aria-current={pot.id === current}
          onClick={() => go(`/p/${pot.id}`)}
        >
          <i style={{ background: band(pot.color) }} />
          {pot.name}
        </button>
      ))}
      <button className="tabpot tabpot-new" aria-current={!current} onClick={() => go('/')}>
        + New
      </button>
    </nav>
  )
}

/** A titled part of the panel. */
export function Section({
  title,
  count,
  children,
}: {
  title: string
  count?: number
  children: ReactNode
}) {
  return (
    <section className="section">
      <h2 className="section-title">
        {title}
        {count ? <b>{count}</b> : null}
      </h2>
      {children}
    </section>
  )
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'go' | 'plain' }

export function Button({ tone = 'plain', className = '', ...rest }: ButtonProps) {
  return <button {...rest} className={`button button-${tone} ${className}`} />
}

/** One member. The circle fills when they have approved. */
export function Face({
  name,
  on,
  tag,
  hint,
  onClick,
}: {
  name: string
  on?: boolean
  tag?: string
  hint?: string
  onClick?: () => void
}) {
  return (
    <button
      className="face"
      data-on={Boolean(on)}
      data-live={Boolean(onClick)}
      disabled={!onClick}
      onClick={onClick}
      title={hint}
    >
      <span className="face-ring">{name.slice(0, 1).toUpperCase()}</span>
      <span className="face-name">{name}</span>
      {tag ? <span className="face-tag">{tag}</span> : null}
    </button>
  )
}

/** The glazes a pot can wear. */
export function Swatches({ value, onPick }: { value: string; onPick: (glaze: Glaze) => void }) {
  return (
    <div className="swatches" role="radiogroup" aria-label="Colour">
      {(Object.keys(glazes) as Glaze[]).map((glaze) => (
        <button
          key={glaze}
          role="radio"
          aria-checked={glaze === value}
          aria-label={glaze}
          title={glaze}
          className="swatch"
          style={{
            background: `linear-gradient(${glazes[glaze].body} 55%, ${glazes[glaze].band} 55%)`,
          }}
          onClick={() => onPick(glaze)}
        />
      ))}
    </div>
  )
}

/** A panel that slides up from the bottom, for forms and lists. */
export function Sheet({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose()
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [onClose])

  // The page behind a sheet stays where it is.
  useEffect(() => {
    const root = document.documentElement
    const before = root.style.overflow
    root.style.overflow = 'hidden'
    return () => {
      root.style.overflow = before
    }
  }, [])

  // The sheet is drawn outside the panel. The panel's blur makes it the frame of every fixed
  // part inside it, so a sheet in the panel sat at the foot of the page, not of the screen.
  return createPortal(
    <div className="veil" onClick={onClose}>
      <div className="sheet" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <h2>{title}</h2>
          <button className="quiet" onClick={onClose}>
            close
          </button>
        </header>
        {children}
      </div>
    </div>,
    document.querySelector('.app') ?? document.body,
  )
}

export function Field({
  label,
  ...rest
}: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="field">
      <span>{label}</span>
      <input {...rest} />
    </label>
  )
}

/** Copies text. Where the browser has no clipboard, or refuses, it rejects. */
export const toClipboard = (text: string) =>
  navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('none'))

/** Copies text and says so. With no clipboard, the text itself shows, to copy by hand. */
export function copy(text: string, say: (message: unknown) => void, what: string) {
  toClipboard(text).then(
    () => say(`${what} copied.`),
    () => say(text),
  )
}

/**
 * The size of the big amount field: as wide as what is typed, with smaller digits past
 * seven characters, so the first digit never leaves the box.
 */
export const fit = (value: string): CSSProperties => {
  const length = Math.max(value.length, 1)
  return {
    width: `${length}ch`,
    fontSize: length > 7 ? `${Math.round((52 * 7) / length)}px` : undefined,
  }
}
