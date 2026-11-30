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
          className="quiet"
          aria-pressed={!muted}
          onClick={() => {
            setMuted(!muted)
            setMutedState(!muted)
          }}
        >
          sound {muted ? 'off' : 'on'}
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

const signs = {
  add: 'M12 5v14M5 12h14',
  bounty: 'M12 3v4M12 17v4M3 12h4M17 12h4M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  pay: 'M7 17 17 7M9 7h8v8',
  invite:
    'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  members:
    'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3.5 19a5.5 5.5 0 0 1 11 0M16 5.2a3 3 0 0 1 0 5.6M17.5 14.3a5.5 5.5 0 0 1 3 4.7',
}

/** One of the pot's main actions: a sign over a short label. */
export function Action({
  sign,
  label,
  ...rest
}: { sign: keyof typeof signs; label: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button {...rest} className="action">
      <span className="action-sign">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
          <path
            d={signs[sign]}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      {label}
    </button>
  )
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

  return (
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
    </div>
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
