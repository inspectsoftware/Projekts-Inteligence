/**
 * The splash from index.html: the Atoma mark drawn as points of light travelling its two rings, the
 * same drawing as the opening of atomalabs.org. The points gather while the app loads. Once the map
 * is ready they fly apart to a few patches of the screen, and the map shows first through those
 * patches. Where the patches lie is drawn anew on every load.
 *
 * It plays whatever the device says about reduced motion: the owner asked for that (2026-11-19).
 */

/** How long the points take to gather into the mark. */
const GATHER_MS = 2800
/** The gathered mark is held a moment before it may scatter. */
const HOLD_MS = 3100
const SCATTER_MS = 2000
/** The round patches the map first shows through. Every three run together into one part of the map. */
const PATCHES = 21

const TAU = Math.PI * 2
// The mark's two rings: how far each is rolled, flattened and set apart, and the camera's distance.
const ROLL = 0.8
const SQUASH = 0.39
const SHIFT = 0.07
const FOCAL = 4.2
const ALPHA = [0.06, 0.13, 0.24, 0.4, 0.6, 0.9]

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1)

/** When the points began to gather, and to scatter. */
let startedAt = 0
let leftAt = 0
let leaving = false

/** Starts the drawing. */
export function startBoot(): void {
  const canvas = document.querySelector<HTMLCanvasElement>('#boot canvas')
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return
  // Light on dark adds up where points overlap; on the light page they are ink instead.
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
  const N = window.matchMedia('(pointer: fine)').matches ? 16000 : 7000
  const BAR = Math.round(N * 0.035)
  const GLINTS = 8
  const th = new Float32Array(N)
  const off = new Float32Array(N)
  const vel = new Float32Array(N)
  const late = new Float32Array(N)
  const sx = new Float32Array(N)
  const sy = new Float32Array(N)
  const sz = new Float32Array(N)
  const px = new Float32Array(N)
  const py = new Float32Array(N)
  const bucket = new Uint8Array(N)
  // The patches: centres in fractions of the screen, radii in its longer side, and when each opens.
  const patchX = new Float32Array(PATCHES)
  const patchY = new Float32Array(PATCHES)
  const patchR = new Float32Array(PATCHES)
  const patchAt = new Float32Array(PATCHES)
  let partX = 0
  let partY = 0
  for (let j = 0; j < PATCHES; j++) {
    if (j % 3 === 0) {
      partX = Math.random()
      partY = Math.random()
      patchAt[j] = Math.random() * 0.25
    } else patchAt[j] = patchAt[j - 1]
    patchX[j] = partX + (Math.random() - 0.5) * 0.2
    patchY[j] = partY + (Math.random() - 0.5) * 0.2
    patchR[j] = 0.09 + Math.random() * 0.08
  }
  // The patch each point flies to, and where in it the point lands (in the screen's longer side).
  const home = new Uint8Array(N)
  const hx = new Float32Array(N)
  const hy = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    home[i] = Math.random() * PATCHES
    const landA = Math.random() * TAU
    const landR = Math.sqrt(Math.random()) * 0.85 * patchR[home[i]]
    hx[i] = landR * Math.cos(landA)
    hy[i] = landR * Math.sin(landA)
    th[i] = Math.random() * TAU
    off[i] = Math.random() + Math.random() - 1 // denser along the middle of the ribbon
    vel[i] = (0.03 + Math.random() * 0.05) * (i & 1 ? 1 : -1)
    late[i] = Math.random() * 0.5
    // Where the point starts from, and scatters to.
    const a = Math.random() * TAU
    const b = Math.acos(2 * Math.random() - 1)
    const r = 1.5 + Math.random() * 1.6
    sx[i] = r * Math.sin(b) * Math.cos(a)
    sy[i] = r * Math.cos(b) * 0.7
    sz[i] = r * Math.sin(b) * Math.sin(a)
  }
  const cosR = Math.cos(ROLL)
  const sinR = Math.sin(ROLL)
  const depth = Math.sqrt(1 - SQUASH * SQUASH)
  // The ground of #boot::before (index.html), drawn here so that patches can be cut out of it: in
  // units of an ellipse through the screen's corners.
  const ground = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  ground.addColorStop(0, dark ? '#191919' : '#ffffff')
  ground.addColorStop(0.7, dark ? '#0a0a0a' : '#ececec')
  let w = 0
  let h = 0
  let dpr = 1
  let last = 0

  const size = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 2)
    w = canvas.width = Math.round(canvas.clientWidth * dpr)
    h = canvas.height = Math.round(canvas.clientHeight * dpr)
  }

  const draw = (now: number) => {
    const T = (now - startedAt) / 1000
    const dt = Math.min((now - last) / 1000, 0.05)
    last = now
    const gather = Math.min((now - startedAt) / GATHER_MS, 1)
    const out = leftAt ? Math.min((now - leftAt) / SCATTER_MS, 1) : 0
    // The mark sways a little, as on the site.
    const yaw = 0.3 * Math.sin(T * 0.21)
    const pitch = 0.07 * Math.sin(T * 0.33)
    const cy = Math.cos(yaw)
    const sy_ = Math.sin(yaw)
    const cp = Math.cos(pitch)
    const sp = Math.sin(pitch)
    const R = (0.62 * Math.min(h, w * 1.9)) / 2.3
    const ox = w * 0.5
    const oy = h * 0.42
    const D = Math.max(w, h)
    for (let i = 0; i < N; i++) {
      let x: number
      let y: number
      let z: number
      if (i < BAR) {
        // The crossbar of the A.
        x = off[i] * 0.34
        y = 0.085 + (th[i] / TAU - 0.5) * 0.012
        z = 0
      } else {
        const t = (th[i] += vel[i] * dt)
        const side = i & 1 ? 1 : -1
        const band = 1 + off[i] * (0.018 + 0.125 * (0.5 - 0.5 * Math.cos(t))) // wide at the top end, a thread at the bottom
        const lx = Math.cos(t) * band
        const ly = Math.sin(t) * band
        x = side * (lx * cosR - ly * SQUASH * sinR + SHIFT)
        y = lx * sinR + ly * SQUASH * cosR
        z = side * ly * depth
      }
      const lit = Math.min(Math.max(0.52 - y * 0.66, 0.045), 1) // the mark is lit from above
      // Gathered from the scattered start.
      const e = 1 - (1 - clamp01((gather - late[i]) / 0.5)) ** 3
      x = sx[i] + (x - sx[i]) * e
      y = sy[i] + (y - sy[i]) * e
      z = sz[i] + (z - sz[i]) * e
      const x1 = x * cy + z * sy_
      const z1 = z * cy - x * sy_
      const y2 = y * cp - z1 * sp
      const z2 = z1 * cp + y * sp
      const s = FOCAL / (FOCAL - z2)
      let X = ox + x1 * s * R
      let Y = oy + y2 * s * R
      let glow = lit * (0.72 + 0.28 * s) * (0.25 + 0.75 * e)
      if (out > 0) {
        // Each point flies to its patch in its own time, and goes out as the map shows there.
        const j = home[i]
        const left = 1 - clamp01((out - patchAt[j] - 0.35) / 0.4) ** 2
        // 255 is no bucket: the point is not drawn.
        if (left === 0) {
          bucket[i] = 255
          continue
        }
        const u = clamp01((out - patchAt[j] - late[i] * 0.2) / 0.4)
        const k = u * u * (3 - 2 * u)
        X += (patchX[j] * w + hx[i] * D - X) * k
        Y += (patchY[j] * h + hy[i] * D - Y) * k
        glow *= left
      }
      px[i] = X
      py[i] = Y
      bucket[i] = Math.min(5, (glow * 6) | 0)
    }
    ctx.clearRect(0, 0, w, h)
    ctx.globalCompositeOperation = 'source-over'
    // What the patches miss clears at the very end.
    ctx.globalAlpha = 1 - clamp01((out - 0.8) / 0.2)
    ctx.setTransform(w * Math.SQRT1_2, 0, 0, h * Math.SQRT1_2, w / 2, h / 2)
    ctx.fillStyle = ground
    ctx.fillRect(-1, -1, 2, 2)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    if (out > 0) {
      // The patches open in the ground, soft at the edge, and the map shows through.
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'destination-out'
      for (let j = 0; j < PATCHES; j++) {
        const open = clamp01((out - patchAt[j] - 0.2) / 0.45)
        if (open === 0) continue
        const r = patchR[j] * D * (1 - (1 - open) ** 3)
        const x = patchX[j] * w
        const y = patchY[j] * h
        const hole = ctx.createRadialGradient(x, y, r * 0.5, x, y, r)
        hole.addColorStop(0, '#000')
        hole.addColorStop(1, 'transparent')
        ctx.fillStyle = hole
        ctx.fillRect(x - r, y - r, 2 * r, 2 * r)
      }
    }
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over'
    ctx.fillStyle = ctx.strokeStyle = dark ? '#fff' : '#0a0a0a'
    const dot = 1.15 * dpr
    for (let b = 0; b < ALPHA.length; b++) {
      ctx.globalAlpha = ALPHA[b]
      ctx.beginPath()
      for (let i = 0; i < N; i++) if (bucket[i] === b) ctx.rect(px[i], py[i], dot, dot)
      ctx.fill()
    }
    // A few points flare, as light does on an edge.
    ctx.globalAlpha = 0.75
    ctx.lineWidth = dpr * 0.8
    ctx.beginPath()
    for (let i = BAR; i < BAR + GLINTS; i++) {
      if (bucket[i] === 255) continue
      const len = (4 + bucket[i] * 3.4) * dpr * (0.6 + 0.4 * Math.sin(T * 1.7 + i))
      ctx.moveTo(px[i] - len, py[i])
      ctx.lineTo(px[i] + len, py[i])
      ctx.moveTo(px[i], py[i] - len)
      ctx.lineTo(px[i], py[i] + len)
    }
    ctx.stroke()
    // finishBoot removes the splash, which ends the drawing.
    if (canvas.isConnected) requestAnimationFrame(draw)
    else window.removeEventListener('resize', size)
  }

  window.addEventListener('resize', size)
  size()
  startedAt = last = performance.now()
  draw(startedAt)
}

/**
 * Lets go of the splash: once the mark has gathered, never mid-way, its points fly apart and the
 * page shows through where they land. Safe to call more than once.
 */
export function finishBoot(): void {
  const boot = document.getElementById('boot')
  if (!boot || leaving) return
  leaving = true
  setTimeout(
    () => {
      leftAt = performance.now()
      boot.classList.add('done')
      setTimeout(() => boot.remove(), SCATTER_MS)
    },
    Math.max(0, startedAt + HOLD_MS - performance.now()),
  )
}
