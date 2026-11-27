// The few parts that sit over the 3D pot: the top bar, the row of members,
// buttons, and a sheet that slides up for anything that needs typing.

import { type ButtonHTMLAttributes, type ReactNode, useEffect, useState } from 'react'
import { isMuted, setMuted } from './sound'

export function Page({
  children,
  onHome,
  side,
}: {
  children: ReactNode
  onHome?: () => void
  side?: ReactNode
}) {
  const [muted, setMutedState] = useState(isMuted())
  return (
    <div className="page">
      <header className="bar">
        <button className="brand" onClick={onHome}>
          pot
        </button>
        <span className="bar-side">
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
          {side}
        </span>
      </header>
      {children}
    </div>
  )
}

/** The words above the pot. */
export function Head({ children }: { children: ReactNode }) {
  return <section className="head">{children}</section>
}

/** Everything below the pot: cards, the members and the main buttons. */
export function Foot({ children }: { children: ReactNode }) {
  return <section className="foot">{children}</section>
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'go' | 'plain' }

export function Button({ tone = 'plain', className = '', ...rest }: ButtonProps) {
  return <button {...rest} className={`button button-${tone} ${className}`} />
}

/** One member under the pot. The ring closes when they have approved. */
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
}: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="field">
      <span>{label}</span>
      <input {...rest} />
    </label>
  )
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
