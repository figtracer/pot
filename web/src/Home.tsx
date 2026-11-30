// The first screen: your pots, and two ways to start a new one. Open a pot
// with friends, or try one alone.

import { useEffect, useRef, useState } from 'react'
import type { Glaze } from '../../shared/money'
import { api, known, remember } from './api'
import { asMember, createLocal, createPasskey, findPasskey, passkeysWork, self } from './keys'
import type { Shell } from './main'
import { withDirector } from './Scene'
import { Button, Field, Page, Section, Sheet, Swatches, Switcher } from './ui'

export function Home({ go, say }: Shell) {
  const me = self()
  const [pot, setPot] = useState('')
  const [name, setName] = useState(me?.name ?? '')
  const [color, setColor] = useState<Glaze>('cream')
  const [busy, setBusy] = useState<string | null>(null)
  const [browserKey, setBrowserKey] = useState(!passkeysWork())
  const [opening, setOpening] = useState(false)
  const pots = known()

  // A setup link from a Telegram chat: the pot made here will live in that chat.
  const chat = new URLSearchParams(location.search).get('chat')
  const [chatTitle, setChatTitle] = useState<string | null>(null)
  useEffect(() => {
    if (!chat) return
    api<{ title: string }>(`/chats/${chat}`).then(
      ({ title }) => {
        setChatTitle(title)
        setPot(title.slice(0, 32))
        setOpening(true)
      },
      (error) => say(error),
    )
  }, [chat, say])

  // A new pot: empty and unbroken. It wears the colour picked for the next pot.
  useEffect(
    () =>
      withDirector((director) => {
        director.setBalances(null)
        director.setRepairs(0)
        director.setProgress(0)
      }),
    [],
  )
  useEffect(() => withDirector((director) => director.setGlaze(color)), [color])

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
    run('Opening…', async () => {
      const key = await myKey('Me')
      const title = pot.trim() || 'Our pot'
      const created = await api<{ id: string; creatorToken: string }>('/pots', {
        name: title,
        color,
        chat: chatTitle ? chat : undefined,
        member: asMember(key),
      })
      remember({ id: created.id, name: title, color, creatorToken: created.creatorToken })
      go(`/p/${created.id}`)
    })

  // A pot with two friends whose keys live in this browser, so one person can
  // see the whole flow. No button opens it: the address `/?demo` does, for the
  // films and for a look alone. `pot` and `me` in the address name the pot and
  // the person. Its keys are browser keys, so it asks for nothing.
  const demo = () =>
    run('Building a demo pot…', async () => {
      const asked = new URLSearchParams(location.search)
      const title = asked.get('pot')?.slice(0, 32) || 'Demo pot'
      const key = self() ?? createLocal(asked.get('me')?.slice(0, 24) || 'You', true)
      const friends = [createLocal('Bea', false), createLocal('Caio', false)]
      const created = await api<{ id: string; creatorToken: string }>('/pots', {
        name: title,
        demo: true,
        color,
        member: asMember(key),
      })
      for (const friend of friends) await api(`/pots/${created.id}/members`, asMember(friend))
      await api(`/pots/${created.id}/seal`, { threshold: 2, creatorToken: created.creatorToken })
      await api(`/pots/${created.id}/fund`, {}).catch(() => {})
      remember({ id: created.id, name: title, color, creatorToken: created.creatorToken })
      go(`/p/${created.id}`)
    })

  const signIn = () =>
    run('Looking for your passkey…', async () => {
      const { pots } = await findPasskey()
      for (const p of pots) remember(p)
      if (pots[0]) go(`/p/${pots[0].id}`)
    })

  const wantsDemo = new URLSearchParams(location.search).has('demo')
  const started = useRef(false)
  useEffect(() => {
    if (!wantsDemo || started.current) return
    started.current = true
    void demo()
  }, [wantsDemo])

  return (
    <Page color={color}>
      <Switcher go={go} />

      {passkeysWork() ? (
        <button className="quiet signin" disabled={Boolean(busy)} onClick={signIn}>
          I already have a passkey
        </button>
      ) : null}

      <div className="intro">
        <h1 className="title">A group chat with a bank account</h1>
        <p className="lede">
          A pot is shared money. Anyone in it can ask to pay someone, and the money moves only when
          enough of you approve.
        </p>
      </div>

      <Button tone="go" disabled={Boolean(busy)} onClick={() => setOpening(true)}>
        {busy ?? 'Open a pot'}
      </Button>

      <Section title="How it works">
        <ol className="steps">
          <li>
            <b>1</b>
            <span>
              <strong>Open a pot</strong> and send your friends the link. Everyone joins with Face
              ID or Touch ID.
            </span>
          </li>
          <li>
            <b>2</b>
            <span>
              <strong>Put money in.</strong> A pot holds OUSD and alphaUSD at once.
            </span>
          </li>
          <li>
            <b>3</b>
            <span>
              <strong>Ask to pay someone.</strong> When enough of you approve, the pot breaks open
              and pays.
            </span>
          </li>
        </ol>
      </Section>

      {pots.length ? (
        <Section title="Your pots" count={pots.length}>
          <ul className="list">
            {pots.map((p) => (
              <li key={p.id}>
                <button className="item" onClick={() => go(`/p/${p.id}`)}>
                  <span className="item-main">{p.name}</span>
                  <span className="item-side">open ›</span>
                </button>
                {chatTitle && me ? (
                  <button
                    className="quiet"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      run('Connecting…', async () => {
                        await api(`/pots/${p.id}/chat`, { chat, by: me.address })
                        go(`/p/${p.id}`)
                      })
                    }
                  >
                    use this pot in {chatTitle}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {opening ? (
        <Sheet title="Open a pot" onClose={() => setOpening(false)}>
          {chatTitle ? (
            <p className="note">
              This pot will live in the Telegram chat <b>{chatTitle}</b>. The chat sees every
              request, and anyone there can ask the bot to pay someone.
            </p>
          ) : null}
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
          <div className="labelled">
            <span>Colour</span>
            <Swatches value={color} onPick={setColor} />
          </div>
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
            {busy ?? 'Open the pot'}
          </Button>
        </Sheet>
      ) : null}
    </Page>
  )
}
