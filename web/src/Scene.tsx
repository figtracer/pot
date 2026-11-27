// The 3D pot behind the page. The canvas mounts once and stays while pages
// change; pages reach the scene through `withDirector`.

import { useEffect, useRef, useState } from 'react'
import type { Director } from './scene/director'

let director: Director | null = null
let waiting: ((director: Director) => void)[] = []

/** Runs `fn` with the scene's director, now or as soon as the scene is ready. */
export function withDirector(fn: (director: Director) => void) {
  if (director) fn(director)
  else waiting.push(fn)
}

let onKnock: (() => void) | null = null

/** Sets what a tap on the pot does, such as approving the open proposal. */
export function setKnock(fn: (() => void) | null) {
  onKnock = fn
}

/** Where the pot sits on screen: in the space left of the panel, or above it on a phone. */
function place(target: Director) {
  if (innerWidth < 960) target.offset(0, 0.27)
  else target.offset(-210 / innerWidth, 0)
}

export function SceneCanvas({ play }: { play: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'off'>('loading')
  const down = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    let dead = false
    // The scene is heavy, so it loads after the page is usable.
    import('./scene/director')
      .then((module) => module.Director.create(canvas.current!))
      .then((made) => {
        if (dead) return made.dispose()
        director = made
        place(made)
        for (const fn of waiting) fn(made)
        waiting = []
        setState('ready')
        // In development, `?smash` breaks the pot by itself, for screenshots.
        if (import.meta.env.DEV && /[?&]smash\b/.test(location.search))
          setTimeout(() => made.land(48), 1500)
      })
      .catch((error) => {
        // The app works without the scene, as on a device with no WebGL.
        console.error(error)
        waiting = []
        setState('off')
      })
    const onResize = () => director && place(director)
    addEventListener('resize', onResize)
    return () => {
      dead = true
      removeEventListener('resize', onResize)
      director?.dispose()
      director = null
    }
  }, [])

  return (
    // The stage sizes the canvas from its parent, so the parent is the viewport.
    // The haze and the grain lie over the picture and take no taps.
    <div className="scene" data-state={state}>
      <div className="haze" aria-hidden />
      <div className="grain" aria-hidden />
      <canvas
        ref={canvas}
        onPointerDown={(event) => (down.current = { x: event.clientX, y: event.clientY })}
        onPointerUp={(event) => {
          const start = down.current
          down.current = null
          // A drag turns the camera; only a tap knocks on the pot.
          if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6) return
          if (director?.knock(event.nativeEvent, play)) onKnock?.()
        }}
      />
    </div>
  )
}
