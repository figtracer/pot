// The first screen: a pot to play with, and two ways in. Open a pot with
// friends, or try one alone.

import { useEffect, useState } from 'react'
import { api, known, remember } from './api'
import { asMember, createLocal, createPasskey, findPasskey, passkeysWork, self } from './keys'
import type { Shell } from './main'
import { withDirector } from './Scene'
import { Button, Field, Foot, Head, Page, Sheet } from './ui'

export function Home({ go, say }: Shell) {
  const me = self()
  const [pot, setPot] = useState('')
  const [name, setName] = useState(me?.name ?? '')
  const [busy, setBusy] = useState<string | null>(null)
  const [browserKey, setBrowserKey] = useState(!passkeysWork())
  const [opening, setOpening] = useState(false)
  const pots = known()

  // A show pot to play with: tap it three times and it breaks.
  useEffect(
    () =>
      withDirector((director) => {
        director.setBalance(2500, true)
        director.setRepairs(2)
        director.setProgress(0)
      }),
    [],
  )

  /** The key for the person at this browser, made on first use. */
  async function myKey(fallbackName: string) {
    const existing = self()
    if (existing) return existing
    const label = name.trim() || fallbackName
    return browserKey ? createLocal(label, true) : createPasskey(label)
  }

  async function run(label: string, task: () => Promise<void>) {
    setBusy(label)
    try {
      await task()
    } catch (error) {
      say(error)
    } finally {
      setBusy(null)
    }
  }

  const open = () =>
    run('Opening the lobby…', async () => {
      const key = await myKey('Me')
      const title = pot.trim() || 'Our pot'
      const created = await api<{ id: string; creatorToken: string }>('/pots', {
        name: title,
        member: asMember(key),
      })
      remember({ id: created.id, name: title, creatorToken: created.creatorToken })
      go(`/p/${created.id}`)
    })

  // A pot with two friends whose keys live in this browser, so one person can
  // see the whole flow.
  const demo = () =>
    run('Building a demo pot…', async () => {
      // The demo must never dead-end, so a closed passkey prompt falls back to a browser key.
      const key = await myKey('You').catch(() => createLocal(name.trim() || 'You', true))
      const friends = [createLocal('Bea', false), createLocal('Caio', false)]
      const created = await api<{ id: string; creatorToken: string }>('/pots', {
        name: 'Demo pot',
        demo: true,
        member: asMember(key),
      })
      for (const friend of friends) await api(`/pots/${created.id}/members`, asMember(friend))
      await api(`/pots/${created.id}/seal`, { threshold: 2, creatorToken: created.creatorToken })
      await api(`/pots/${created.id}/fund`, {}).catch(() => {})
      remember({ id: created.id, name: 'Demo pot', creatorToken: created.creatorToken })
      go(`/p/${created.id}`)
    })

  const signIn = () =>
    run('Looking for your passkey…', async () => {
      const { pots } = await findPasskey()
      for (const p of pots) remember(p)
      if (pots[0]) go(`/p/${pots[0].id}`)
    })

  return (
    <Page>
      <Head>
        <h1 className="hero">A group chat with a bank account</h1>
        <p className="sub">
          Money that moves only when enough of you say yes. No app, no seed phrase.
        </p>
      </Head>

      <Foot>
        <p className="hint">{busy ?? 'Go on, knock on it. Three knocks and it breaks.'}</p>
        {pots.length ? (
          <div className="pills">
            {pots.slice(0, 4).map((p) => (
              <button key={p.id} className="pill" onClick={() => go(`/p/${p.id}`)}>
                {p.name} ›
              </button>
            ))}
          </div>
        ) : null}
        <div className="dock">
          <Button disabled={Boolean(busy)} onClick={demo}>
            Try it alone
          </Button>
          <Button tone="go" disabled={Boolean(busy)} onClick={() => setOpening(true)}>
            Open a pot
          </Button>
        </div>
        {passkeysWork() ? (
          <button className="quiet" disabled={Boolean(busy)} onClick={signIn}>
            I already have a passkey
          </button>
        ) : null}
      </Foot>

      {opening ? (
        <Sheet title="Open a pot" onClose={() => setOpening(false)}>
          <Field
            label="Pot"
            autoFocus
            value={pot}
            maxLength={32}
            placeholder="Lisbon trip"
            onChange={(e) => setPot(e.target.value)}
          />
          {me ? null : (
            <Field
              label="You"
              value={name}
              maxLength={24}
              placeholder="your name"
              onChange={(e) => setName(e.target.value)}
            />
          )}
          <p className="fine">
            {me
              ? `You are ${me.name}. Your friends join from a link.`
              : browserKey
                ? 'Your key will be stored in this browser.'
                : 'You will make a passkey with Face ID, Touch ID or a security key.'}{' '}
            {!me && passkeysWork() ? (
              <button className="quiet" onClick={() => setBrowserKey(!browserKey)}>
                {browserKey ? 'Use a passkey' : 'Use a browser key instead'}
              </button>
            ) : null}
          </p>
          <Button tone="go" disabled={Boolean(busy)} onClick={open}>
            {busy ?? 'Open the lobby'}
          </Button>
        </Sheet>
      ) : null}
    </Page>
  )
}
