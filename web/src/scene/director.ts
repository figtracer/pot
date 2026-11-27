// The director: it owns the scene's parts and turns what happens to a pot
// (money arrives, a member approves, a proposal lands) into what the 3D pot
// does. The React app talks only to this file.

import * as THREE from 'three/webgpu'
import { currencies, type Glaze, glazes } from '../../../shared/money'
import * as sound from '../sound'
import { createCoins } from './coins'
import { createPhysics } from './physics'
import { createStage } from './stage'
import type { Body, Coins, Physics, Stage, Vessel } from './types'
import { createVessel } from './vessel'

export class Director {
  private bodies: Body[] = []
  private busy: Promise<void> = Promise.resolve()
  private dollars: number | null = null
  private glaze: Glaze = 'cream'
  private cracks = 0
  private knocks = 0
  private gone = false
  private max: number

  private constructor(
    private stage: Stage,
    private vessel: Vessel,
    private physics: Physics,
    private coins: Coins,
  ) {
    this.max = stage.ctx.quality === 'high' ? 72 : 36
    physics.setContainer(vessel.cavity)
    stage.onFrame((dt, now) => {
      physics.step(dt)
      vessel.update(dt, now)
      coins.update(dt, now)
    })
  }

  static async create(canvas: HTMLCanvasElement) {
    const stage = await createStage(canvas)
    const [vessel, physics] = await Promise.all([createVessel(stage.ctx), createPhysics()])
    const kinds = currencies.map(({ color, mark }) => ({ color, mark }))
    const coins = await createCoins(stage.ctx, physics, vessel, kinds)
    return new Director(stage, vessel, physics, coins)
  }

  /** Waits in stage time, which stops with the frames, so a sequence never runs ahead of them. */
  private wait(seconds: number) {
    return new Promise<void>((done) => {
      let passed = 0
      const stop = this.stage.onFrame((dt) => {
        passed += dt
        if (passed < seconds) return
        stop()
        done()
      })
    })
  }

  /** A full pot at a million dollars, a few coins at one: the count grows with the digits. */
  private coinsFor(dollars: number) {
    if (dollars <= 0) return 0
    return Math.min(this.max, Math.round((4 + 9.5 * Math.log10(dollars + 1)) * (this.max / 72)))
  }

  /** Runs one sequence at a time, so a repair never overlaps the next smash. */
  private queue(task: () => Promise<void>) {
    // A sequence still waiting when the scene is disposed never runs.
    this.busy = this.busy
      .then(() => (this.gone ? undefined : task()))
      .catch((error) => console.error(error))
    return this.busy
  }

  private get front() {
    const angle = (Math.random() - 0.5) * 1.6
    return new THREE.Vector3(
      Math.sin(angle) * 0.95,
      0.6 + Math.random() * 0.6,
      Math.cos(angle) * 0.95,
    )
  }

  /** Shares the coins between the currencies as the money is shared, each held one at least once. */
  private share(amounts: number[]) {
    const total = amounts.reduce((sum, amount) => sum + amount, 0)
    const coins = this.coinsFor(total)
    const counts = amounts.map((amount) =>
      amount > 0 ? Math.max(1, Math.round((coins * amount) / total)) : 0,
    )
    // Rounding can pass the limit; take the surplus from the largest pile.
    let over = counts.reduce((sum, count) => sum + count, 0) - this.max
    while (over-- > 0) counts[counts.indexOf(Math.max(...counts))]! -= 1
    return counts
  }

  /**
   * Shows a pot's money: dollars held in each currency, in the order of
   * `currencies`. The first call fills the pot at once; later rises rain coins in.
   */
  setBalances(amounts: number[] | null, instant = false) {
    const before = this.dollars
    const dollars = amounts ? amounts.reduce((sum, amount) => sum + amount, 0) : null
    this.dollars = dollars
    this.queue(async () => {
      const none = currencies.map(() => 0)
      if (!amounts || !dollars) return this.coins.setCounts(none)
      if (before == null || instant)
        return this.coins.setCounts(this.share(amounts), { instant: true })
      // A fall in the balance is a payment, and `land` already sent those coins away.
      if (dollars <= before) return
      const had = this.coins.count
      this.coins.setCounts(this.share(amounts))
      const more = Math.max(0, this.coins.count - had)
      // About twelve coins drop in each second.
      if (more) sound.coins(more, more / 12 + 0.3)
    })
  }

  /** Repaints the pot. */
  setGlaze(name: string) {
    const glaze = name in glazes ? (name as Glaze) : 'cream'
    if (glaze === this.glaze) return
    this.glaze = glaze
    this.vessel.setColor(glazes[glaze].body, glazes[glaze].band)
  }

  /** Shows how far the open proposal is from the threshold, 0 to 1. A rise is a member's knock. */
  setProgress(level: number) {
    // The last stretch is kept for the moment the proposal lands.
    const next = Math.min(level, 1) * 0.85
    if (next === this.cracks) return
    const rose = next > this.cracks
    this.cracks = next
    this.queue(async () => {
      if (this.vessel.broken) return
      const at = this.front
      this.vessel.setCracks(next, at)
      if (rose) {
        this.strike(at, 0.75)
        sound.crack(next)
      }
      this.stage.frame(next > 0 ? 'tense' : 'idle')
    })
  }

  private strike(at: THREE.Vector3, strength: number) {
    this.vessel.hit(at, strength)
    sound.knock(strength)
    if (this.coins.count) sound.coins(Math.min(this.coins.count, 6), 0.25, 0.05)
    this.coins.rattle(strength)
    this.stage.shake(strength * 0.35)
    this.stage.flash(at, '#fff3d6', strength * 0.6)
  }

  /** The mend lines an old pot already has. */
  setRepairs(count: number) {
    this.vessel.setRepairs(count)
  }

  /**
   * A proposal reached its threshold: the pot breaks, `paid` dollars of coins
   * of one currency fly away, the rest gather, and the pot is repaired with
   * one more fine line.
   */
  land(paid: number, currency = 0) {
    return this.queue(async () => {
      const { stage, vessel, physics, coins } = this
      const heart = new THREE.Vector3(0, 0.8, 0)
      vessel.setCracks(1, this.front)
      stage.frame('wide')
      sound.crack(1)
      await this.wait(0.35)

      physics.setContainer(null)
      this.bodies = vessel.shatter().map((shard) => physics.addShard(shard))
      physics.explode(heart, 1)
      stage.shake(1)
      sound.shatter()
      stage.flash(heart, '#ffffff', 1)
      await this.wait(1.5)

      if (paid > 0 && coins.count > 0) {
        const leaving = Math.min(coins.count, Math.max(1, Math.round(2 + 2 * Math.log10(paid + 1))))
        sound.payOut(leaving)
        await coins.payOut(leaving, new THREE.Vector3(7, 3.5, 1.5), currency)
      }
      await this.wait(0.3)

      for (const body of this.bodies) physics.remove(body)
      this.bodies = []
      sound.mend(1.8)
      await Promise.all([vessel.reassemble(1.8), coins.gather()])
      stage.flash(heart, '#ffffff', 0.45)
      physics.setContainer(vessel.cavity)
      coins.release()
      sound.coins(Math.min(coins.count, 8), 0.5, 0.06)
      this.cracks = 0
      stage.frame('idle')
    })
  }

  /**
   * A tap on the canvas; true if it hit the pot. On a real pot it only rattles the coins. In `play`
   * mode, as on the home page, three knocks break the pot and it repairs itself.
   */
  knock(event: PointerEvent, play: boolean) {
    const at = this.stage.pick(event)
    if (!at || this.vessel.broken) return false
    this.strike(at, 0.5)
    if (!play) return true
    this.knocks += 1
    this.vessel.setCracks(Math.min(this.knocks / 3, 1) * 0.85, at)
    if (this.knocks >= 3) {
      this.knocks = 0
      this.land(0)
    }
    return true
  }

  /** Shifts the pot on screen so the panels do not cover it. */
  offset(x: number, y: number) {
    this.stage.offset(x, y)
  }

  dispose() {
    this.gone = true
    this.coins.dispose()
    this.vessel.dispose()
    this.physics.dispose()
    this.stage.dispose()
  }
}
