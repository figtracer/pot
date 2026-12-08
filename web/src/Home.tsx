// The first screen: your pots, and two ways to start a new one. Open a pot
// with friends.

import { useEffect, useRef, useState } from 'react'
import { currenciesOn, type Glaze } from '../../shared/money'
import { isNetwork, type Network } from '../../shared/network'
import { api, known, remember } from './api'
import {
  act,
  createLocal,
  createPasskey,
  drop,
  join,
  type Key,
  openPot,
  passkeysWork,
  self,
  signIn,
  warm,
} from './keys'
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

  // The network of the pot that this page opens: the one the address asks for with
  // `?network=`, or else the one the server gives a new pot. It decides which money the pot
  // holds, so the page says it before the pot is made.
  const asked = new URLSearchParams(location.search).get('network')
  const [network, setNetwork] = useState<Network | null>(isNetwork(asked) ? asked : null)
  useEffect(() => {
    if (network) return
    api<{ network: Network }>('/network').then(
      (answer) => setNetwork(answer.network),
      // With no answer the page names no money, and the server still picks the network.
      () => {},
    )
  }, [network])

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
      const created = await openPot(key, {
        name: title,
        color,
        chat: chatTitle ? chat : undefined,
        network: isNetwork(asked) ? asked : undefined,
      })
      remember({ id: created.id, name: title, color, creatorToken: created.creatorToken })
      go(`/p/${created.id}`)
    })

  // A pot with two friends whose keys live in this browser, so one person can
  // see the whole flow. No button opens it: the address `/?demo` does, for the
  // films and for a look alone. `pot` and `me` in the address name the pot and
  // the person. Its keys are browser keys, so it asks for nothing.
  const demo = (pot: string | null, person: string | null) =>
    run('Building a demo pot…', async () => {
      const title = pot?.trim().slice(0, 32) || 'Demo pot'
      // The demo's keys are marked as such: they act in this pot only and leave with it.
      const made: Key[] = []
      const local = (name: string, isSelf: boolean) => {
        const key = createLocal(name, isSelf, true)
        made.push(key)
        return key
      }
      let created: { id: string; creatorToken: string } | undefined
      try {
        const key = self() ?? local(person?.trim().slice(0, 24) || 'You', true)
        created = await openPot(key, { name: title, demo: true, color })
        for (const name of ['Bea', 'Caio'])
          await join({ id: created.id, members: [] }, local(name, false))
        await api(`/pots/${created.id}/seal`, { threshold: 2, creatorToken: created.creatorToken })
        await api(`/pots/${created.id}/fund`, {}).catch(() => {})
        remember({ id: created.id, name: title, color, creatorToken: created.creatorToken })
        go(`/p/${created.id}`)
      } catch (error) {
        // A demo that was not built leaves nothing behind: no keys here, no pot there.
        drop(made)
        if (created)
          void api(`/pots/${created.id}/delete`, { creatorToken: created.creatorToken }).catch(
            () => {},
          )
        throw error
      }
    })

  // The Sign in button goes straight to the passkey prompt, so its challenge is fetched
  // before the press, and again when it gets old.
  useEffect(() => {
    if (!passkeysWork()) return
    warm()
    const timer = setInterval(() => document.hidden || warm(), 5000)
    return () => clearInterval(timer)
  }, [])

  const findPots = () =>
    run('Looking for your passkey…', async () => {
      // The server answers only with pots that the passkey is in, so there is at least one.
      const { pots } = await signIn()
      for (const p of pots) remember(p)
      go(`/p/${pots[0]!.id}`)
    })

  const wantsDemo = new URLSearchParams(location.search).has('demo')
  const started = useRef(false)
  useEffect(() => {
    if (!wantsDemo || started.current) return
    started.current = true
    const asked = new URLSearchParams(location.search)
    // The address loses `?demo` first, so Back from the pot does not build one more.
    history.replaceState(null, '', '/')
    void demo(asked.get('pot'), asked.get('me'))
  }, [wantsDemo])

  return (
    <Page color={color}>
      <Switcher go={go} />

      <div className="intro">
        <h1 className="title">A group chat with a bank account</h1>
        <p className="lede">
          A pot is shared money. Anyone in it can ask to pay someone, and the money moves only when
          enough of you approve.
        </p>
      </div>

      {/* The two ways in: a new pot, or the pots of a passkey, such as those joined on
          another device. A browser with no passkeys has only the first. */}
      {passkeysWork() ? (
        <div className="pair">
          <Button tone="go" disabled={Boolean(busy)} onClick={() => setOpening(true)}>
            Open a pot
          </Button>
          <Button
            title="Find your pots with the passkey you joined them with"
            disabled={Boolean(busy)}
            onClick={findPots}
          >
            {busy ?? 'Sign in'}
          </Button>
        </div>
      ) : (
        <Button tone="go" disabled={Boolean(busy)} onClick={() => setOpening(true)}>
          {busy ?? 'Open a pot'}
        </Button>
      )}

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
              <strong>Put money in.</strong>
              {network
                ? ` A pot holds ${currenciesOn(network)
                    .map((c) => c.symbol)
                    .join(' and ')} at once.`
                : null}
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

      {/* The tabs at the top list this browser's pots. This list shows only for a chat's
          setup link, where one of them can move into the chat. */}
      {chatTitle && me && pots.length ? (
        <Section title={`Or use a pot you have in ${chatTitle}`}>
          <ul className="list">
            {pots.map((p) => (
              <li key={p.id}>
                <button
                  className="item"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    run('Connecting…', async () => {
                      await act(p.id, me, `/pots/${p.id}/chat`, { chat })
                      go(`/p/${p.id}`)
                    })
                  }
                >
                  <span className="item-main">{p.name}</span>
                  <span className="item-side">use ›</span>
                </button>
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
          {network ? (
            <p className="fine">
              {network === 'testnet'
                ? 'This pot is on Tempo testnet, so its money is test money.'
                : 'This pot holds real money.'}
            </p>
          ) : null}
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
