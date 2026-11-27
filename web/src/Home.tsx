// The first screen: open a pot with friends, try one alone, or come back
// to a pot with a passkey.

import { useEffect, useState } from 'react'
import { api, known, remember } from './api'
import { asMember, createLocal, createPasskey, findPasskey, passkeysWork, self } from './keys'
import type { Shell } from './main'
import { withDirector } from './Scene'
import { Device, Key, Lcd, Lock, Stage, Tray } from './ui'

export function Home({ go, say }: Shell) {
  const me = self()
  const [pot, setPot] = useState('')
  const [name, setName] = useState(me?.name ?? '')
  const [busy, setBusy] = useState<string | null>(null)
  const [browserKey, setBrowserKey] = useState(!passkeysWork())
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
    run('Opening the lobby', async () => {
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
    run('Building a demo pot', async () => {
      const key = await myKey('You')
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
    run('Looking for your passkey', async () => {
      const { pots } = await findPasskey()
      for (const p of pots) remember(p)
      if (pots[0]) go(`/p/${pots[0].id}`)
    })

  return (
    <Stage>
      <Device>
        <Lcd>
          <div className="lcd-top">
            <span>NEW POT</span>
            <span>{busy ? 'WORKING' : 'READY'}</span>
          </div>
          <div className="lcd-big lcd-word">{busy ?? 'pot'}</div>
          <div className="lcd-fields">
            <label>
              <span>pot</span>
              <input
                value={pot}
                maxLength={32}
                placeholder="Lisbon trip"
                onChange={(e) => setPot(e.target.value)}
              />
            </label>
            {me ? null : (
              <label>
                <span>you</span>
                <input
                  value={name}
                  maxLength={24}
                  placeholder="your name"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
            )}
          </div>
        </Lcd>

        <div className="locks" aria-hidden>
          <Lock name={name.trim() || me?.name || 'you'} on />
          <Lock name="friend" on />
          <Lock name="friend" on={false} />
        </div>

        <div className="pad pad-home">
          <Key tone="go" span={4} disabled={Boolean(busy)} onClick={open}>
            OPEN A POT
          </Key>
          <Key tone="sage" span={2} disabled={Boolean(busy)} onClick={demo}>
            TRY IT ALONE
          </Key>
          <Key span={2} disabled={Boolean(busy) || !passkeysWork()} onClick={signIn}>
            I HAVE A PASSKEY
          </Key>
        </div>

        <p className="fine">
          {me
            ? `Signed in as ${me.name}.`
            : browserKey
              ? 'Your key will be stored in this browser.'
              : 'You will make a passkey with Face ID, Touch ID or a security key.'}{' '}
          {!me && passkeysWork() ? (
            <button className="link" onClick={() => setBrowserKey(!browserKey)}>
              {browserKey ? 'Use a passkey' : 'No passkey? Use a browser key'}
            </button>
          ) : null}
        </p>
      </Device>

      <Tray>
        <h2>A group chat with a bank account</h2>
        <ol className="steps">
          <li>
            <b>1</b>
            <span>Open a pot and send the link to your friends.</span>
          </li>
          <li>
            <b>2</b>
            <span>Everyone joins with a passkey. No app, no seed phrase.</span>
          </li>
          <li>
            <b>3</b>
            <span>Money moves only when enough of you approve.</span>
          </li>
        </ol>
        {pots.length ? (
          <>
            <h3>Your pots</h3>
            <ul className="rows">
              {pots.map((p) => (
                <li key={p.id}>
                  <button className="row" onClick={() => go(`/p/${p.id}`)}>
                    <span className="avatar">{p.name.slice(0, 1).toUpperCase()}</span>
                    <span className="row-main">{p.name}</span>
                    <span className="row-side">open ›</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        <p className="fine fine-tray">
          Pot runs on Tempo testnet. Each pot is one account that the chain itself guards: the
          server passes messages and never holds a key.
        </p>
      </Tray>
    </Stage>
  )
}
