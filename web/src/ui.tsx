// The physical parts that every screen is built from: the pot's body, its
// screen, its keys and the tray that sits beside it.

import { type ButtonHTMLAttributes, type ReactNode, useState } from 'react'
import { isMuted, setMuted } from './sound'

export function Stage({ children, onHome }: { children: ReactNode; onHome?: () => void }) {
  const [muted, setMutedState] = useState(isMuted())
  return (
    <div className="stage">
      <header className="bar">
        <button className="brand" onClick={onHome}>
          pot
        </button>
        <span className="bar-side">
          <button
            className="mute"
            aria-pressed={!muted}
            onClick={() => {
              setMuted(!muted)
              setMutedState(!muted)
            }}
          >
            sound {muted ? 'off' : 'on'}
          </button>
          <span className="net">testnet · play money</span>
        </span>
      </header>
      <main className="bench">{children}</main>
    </div>
  )
}

export function Device({ children }: { children: ReactNode }) {
  return (
    <section className="device">
      <div className="vents" aria-hidden>
        <i />
        <i />
        <i />
      </div>
      {children}
    </section>
  )
}

export function Lcd({ children }: { children: ReactNode }) {
  return <div className="lcd">{children}</div>
}

type KeyProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: 'plain' | 'sage' | 'go'
  span?: 1 | 2 | 3 | 4
}

export function Key({ tone = 'plain', span = 1, className = '', ...rest }: KeyProps) {
  return <button {...rest} className={`key key-${tone} span-${span} ${className}`} />
}

export function Tray({ children }: { children: ReactNode }) {
  return <aside className="tray">{children}</aside>
}

export function Tabs<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: { id: T; label: string; badge?: number }[]
  onChange: (id: T) => void
}) {
  return (
    <div className="tabs" role="tablist">
      {options.map((o) => (
        <button
          key={o.id}
          role="tab"
          aria-selected={o.id === value}
          className="tab"
          onClick={() => onChange(o.id)}
        >
          {o.label}
          {o.badge ? <b>{o.badge}</b> : null}
        </button>
      ))}
    </div>
  )
}

/** A lock on the pot's face. Its bar turns when the member has approved. */
export function Lock({
  name,
  on,
  hint,
  tag,
  onClick,
}: {
  name: string
  on: boolean
  hint?: string
  tag?: string
  onClick?: () => void
}) {
  return (
    <button
      className="lock"
      data-on={on}
      data-live={Boolean(onClick)}
      disabled={!onClick}
      onClick={onClick}
      title={hint}
    >
      <span className="led" />
      <span className="barrel">
        <span className="slot" />
      </span>
      <span className="who">{name}</span>
      {tag ? <span className="tag">{tag}</span> : null}
    </button>
  )
}
