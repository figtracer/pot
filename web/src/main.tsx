import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PairingPage } from './agents'
import { Home } from './Home'
import { PotPage } from './PotPage'
import { SceneCanvas } from './Scene'
import './styles.css'

export type Shell = {
  go: (path: string) => void
  // Shows a short message at the bottom of the page.
  say: (message: unknown) => void
}

function App() {
  const [path, setPath] = useState(location.pathname)
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    const onPop = () => setPath(location.pathname)
    addEventListener('popstate', onPop)
    return () => removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 5000)
    return () => clearTimeout(timer)
  }, [toast])

  const go = useCallback((next: string) => {
    history.pushState(null, '', next)
    setPath(next)
  }, [])

  const say = useCallback((message: unknown) => {
    const text = message instanceof Error ? message.message : String(message)
    // A cancelled passkey prompt is not an error worth reading.
    setToast(
      /not allowed|abort|cancel/i.test(text) ? 'Passkey prompt closed. Nothing was signed.' : text,
    )
  }, [])

  const shell = { go, say }
  const potId = path.match(/^\/p\/([a-z0-9]+)/)?.[1]
  // A pairing link is for an agent. Opened in a browser, it says how to give it to one.
  const pairing = path.match(/^\/agents\/pair\/([a-z0-9]+)/)?.[1]

  return (
    <>
      <SceneCanvas play={!potId} />
      {potId ? (
        <PotPage key={potId} id={potId} {...shell} />
      ) : pairing ? (
        <PairingPage code={pairing} {...shell} />
      ) : (
        <Home {...shell} />
      )}
      {toast ? (
        <div className="toast" role="status" onClick={() => setToast(null)}>
          {toast}
        </div>
      ) : null}
    </>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
