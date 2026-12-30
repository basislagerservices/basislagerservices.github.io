/*
 * Copyright 2025-2026 Basislager Services
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <http://www.gnu.org/licenses/>.
 */

import { randomElement } from '../common/utils.js'
import { Layer } from './layer.js'

const ROCKET_GRAVITY = 900 // Pixels per second^2 for ascending rockets
const SPARK_GRAVITY = 150 // Pixels per second^2 for falling sparks
const MAX_ROCKETS = 16
const MIN_LAUNCH_INTERVAL = 120 // Milliseconds between launches

// Harmonious base/accent hue pairs for the bursts.
// prettier-ignore
const PALETTES = [
  [45, 20],   // gold & amber
  [330, 190], // pink & cyan
  [180, 280], // turquoise & violet
  [100, 50],  // lime & gold
  [15, 340],  // coral & magenta
  [210, 45],  // blue & gold
]

/**
 * A fireworks layer: every live posting or rating update launches a rocket
 * that rises, leaves a glowing trail, and explodes into colorful sparks.
 */
export class FireworksLayer extends Layer {
  constructor(canvas, { maxRockets = MAX_ROCKETS, launchInterval = MIN_LAUNCH_INTERVAL } = {}) {
    super(canvas)
    this.maxRockets = maxRockets
    this.launchInterval = launchInterval
    this.rockets = []
    this.explosions = []
    this.lastLaunch = 0
    this.lastTime = performance.now()
  }

  /** Launch a rocket when a live posting arrives. */
  handlePosting(p) {
    if (p.source === 'history') return
    this.#launch()
  }

  /** Launch a rocket when a live rating update arrives. */
  handleVoteUpdate(u) {
    if (u.source === 'history') return
    this.#launch()
  }

  animate() {
    const now = performance.now()
    const dt = Math.min((now - this.lastTime) / 1000, 0.05)
    this.lastTime = now

    const ctx = this.ctx
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'

    for (let i = this.rockets.length - 1; i >= 0; i--) {
      const rocket = this.rockets[i]
      this.#updateRocket(rocket, dt)
      this.#drawRocket(rocket)
      if (rocket.exploded) {
        this.#explode(rocket)
        this.rockets.splice(i, 1)
      }
    }

    for (let i = this.explosions.length - 1; i >= 0; i--) {
      const explosion = this.explosions[i]
      this.#updateExplosion(explosion, dt)
      this.#drawExplosion(explosion, now)
      if (explosion.life <= 0) this.explosions.splice(i, 1)
    }

    ctx.restore()
  }

  resize(oldWidth, oldHeight, newWidth, newHeight) {
    const scaleX = newWidth / oldWidth
    const scaleY = newHeight / oldHeight
    const scale = (point) => {
      point.x *= scaleX
      point.y *= scaleY
    }

    for (const rocket of this.rockets) {
      scale(rocket)
      for (const point of rocket.trail) scale(point)
    }
    for (const explosion of this.explosions) {
      scale(explosion)
      for (const spark of explosion.sparks) {
        scale(spark)
        for (const point of spark.trail) scale(point)
      }
    }
  }

  #launch() {
    const now = performance.now()
    if (now - this.lastLaunch < this.launchInterval) return
    if (this.rockets.length + this.explosions.length >= this.maxRockets) return
    this.lastLaunch = now

    const w = this.canvas.width
    const h = this.canvas.height
    const rise = h * (0.35 + Math.random() * 0.3)
    // Choose vy so the rocket reaches its apex after rising `rise` pixels.
    const vy = -Math.sqrt(2 * ROCKET_GRAVITY * rise)
    const flightTime = -vy / ROCKET_GRAVITY
    const drift = (Math.random() - 0.5) * Math.min(240, w * 0.3)
    const [hue, accent] = randomElement(PALETTES)

    this.rockets.push({
      x: w * (0.1 + 0.8 * Math.random()),
      y: h + 8,
      vx: drift / flightTime,
      vy: vy,
      hue: hue,
      accent: accent,
      trail: [],
      exploded: false,
    })
  }

  #updateRocket(rocket, dt) {
    rocket.trail.push({ x: rocket.x, y: rocket.y, age: 0 })
    for (const point of rocket.trail) point.age += dt
    while (rocket.trail.length > 0 && rocket.trail[0].age > 0.35) rocket.trail.shift()

    rocket.vy += ROCKET_GRAVITY * dt
    rocket.x += rocket.vx * dt
    rocket.y += rocket.vy * dt

    if (rocket.vy >= 0) rocket.exploded = true
  }

  #drawRocket(rocket) {
    const ctx = this.ctx
    for (let i = 1; i < rocket.trail.length; i++) {
      const a = rocket.trail[i - 1]
      const b = rocket.trail[i]
      const t = i / rocket.trail.length
      ctx.strokeStyle = `hsla(${rocket.hue}, 100%, ${55 + 30 * t}%, ${0.55 * t})`
      ctx.lineWidth = 1 + 3 * t
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }

    const glow = ctx.createRadialGradient(rocket.x, rocket.y, 0, rocket.x, rocket.y, 14)
    glow.addColorStop(0, 'rgba(255, 255, 255, 0.95)')
    glow.addColorStop(0.3, `hsla(${rocket.hue}, 100%, 70%, 0.6)`)
    glow.addColorStop(1, `hsla(${rocket.hue}, 100%, 50%, 0)`)
    ctx.fillStyle = glow
    ctx.beginPath()
    ctx.arc(rocket.x, rocket.y, 14, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = '#fff'
    ctx.beginPath()
    ctx.arc(rocket.x, rocket.y, 2.5, 0, Math.PI * 2)
    ctx.fill()
  }

  #explode(rocket) {
    const style = randomElement(['peony', 'ring', 'willow'])
    const count = style === 'ring' ? 44 : 50 + Math.floor(Math.random() * 20)
    const sparks = []

    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.12
      let speed
      let hue
      let life
      let drag
      let gravity = SPARK_GRAVITY

      if (style === 'ring') {
        speed = 190 * (0.95 + Math.random() * 0.1)
        hue = rocket.accent + (Math.random() - 0.5) * 15
        life = 1.1 + Math.random() * 0.3
        drag = 1.3
      } else if (style === 'willow') {
        speed = (80 + Math.random() * 110)
        hue = 45 + (Math.random() - 0.5) * 20
        life = 1.5 + Math.random() * 0.7
        drag = 0.9
        gravity = SPARK_GRAVITY * 2
      } else {
        speed = (70 + (i % 3) * 65) * (0.7 + Math.random() * 0.6)
        hue = (Math.random() < 0.75 ? rocket.hue : rocket.accent) + (Math.random() - 0.5) * 25
        life = 0.9 + Math.random() * 0.7
        drag = 1.4 + Math.random() * 0.8
      }

      sparks.push({
        x: rocket.x,
        y: rocket.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        hue: hue,
        drag: drag,
        gravity: gravity,
        life: life,
        maxLife: life,
        size: 1.5 + Math.random() * 1.8,
        twinkle: Math.random() * Math.PI * 2,
        trailLength: style === 'willow' ? 10 : 5,
        trail: [],
      })
    }

    this.explosions.push({
      x: rocket.x,
      y: rocket.y,
      hue: rocket.hue,
      sparks: sparks,
      flash: 0.18,
      life: Math.max(...sparks.map((s) => s.maxLife)),
    })
  }

  #updateExplosion(explosion, dt) {
    explosion.life -= dt
    explosion.flash = Math.max(0, explosion.flash - dt)

    for (const spark of explosion.sparks) {
      if (spark.life <= 0) continue
      spark.life -= dt

      spark.trail.push({ x: spark.x, y: spark.y })
      while (spark.trail.length > spark.trailLength) spark.trail.shift()

      const damping = Math.exp(-spark.drag * dt)
      spark.vx *= damping
      spark.vy = spark.vy * damping + spark.gravity * dt
      spark.x += spark.vx * dt
      spark.y += spark.vy * dt
    }
  }

  #drawExplosion(explosion, now) {
    const ctx = this.ctx

    if (explosion.flash > 0) {
      const a = explosion.flash / 0.18
      const r = 30 + 70 * (1 - a)
      const grad = ctx.createRadialGradient(explosion.x, explosion.y, 0, explosion.x, explosion.y, r)
      grad.addColorStop(0, `rgba(255, 255, 255, ${0.6 * a})`)
      grad.addColorStop(0.4, `hsla(${explosion.hue}, 100%, 75%, ${0.3 * a})`)
      grad.addColorStop(1, `hsla(${explosion.hue}, 100%, 50%, 0)`)
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(explosion.x, explosion.y, r, 0, Math.PI * 2)
      ctx.fill()
    }

    for (const spark of explosion.sparks) {
      if (spark.life <= 0) continue
      const t = spark.life / spark.maxLife
      const flicker = 0.8 + 0.2 * Math.sin(now * 0.03 + spark.twinkle)
      const alpha = Math.min(1, t * 1.5) * flicker

      if (spark.trail.length > 1) {
        ctx.strokeStyle = `hsla(${spark.hue}, 100%, 65%, ${0.4 * alpha})`
        ctx.lineWidth = spark.size * t
        ctx.beginPath()
        ctx.moveTo(spark.trail[0].x, spark.trail[0].y)
        for (const point of spark.trail) ctx.lineTo(point.x, point.y)
        ctx.lineTo(spark.x, spark.y)
        ctx.stroke()
      }

      const halo = spark.size * (2 + 3 * t)
      ctx.fillStyle = `hsla(${spark.hue}, 100%, 60%, ${0.2 * alpha})`
      ctx.beginPath()
      ctx.arc(spark.x, spark.y, halo, 0, Math.PI * 2)
      ctx.fill()

      ctx.fillStyle = `hsla(${spark.hue}, 100%, ${70 + 25 * t}%, ${alpha})`
      ctx.beginPath()
      ctx.arc(spark.x, spark.y, Math.max(0.5, spark.size * t), 0, Math.PI * 2)
      ctx.fill()
    }
  }
}
