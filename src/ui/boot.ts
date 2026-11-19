/**
 * The splash from index.html: the Atoma mark drawn as points of light travelling its two rings, the
 * same drawing as the opening of atomalabs.org. The points gather while the app loads, and scatter
 * over the map once it is ready.
 */

/** How long the points take to gather into the mark. */
const GATHER_MS = 2800
/** The gathered mark is held a moment before it may scatter. */
const HOLD_MS = 3100
const SCATTER_MS = 1300

const TAU = Math.PI * 2
// The mark's two rings: how far each is rolled, flattened and set apart, and the camera's distance.
const ROLL = 0.8
const SQUASH = 0.39
const SHIFT = 0.07
const FOCAL = 4.2
const ALPHA = [0.06, 0.13, 0.24, 0.4, 0.6, 0.9]

const prefersStill = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1)

/** When the points began to gather, and to scatter. */
let startedAt = 0
let leftAt = 0
let leaving = false

/** Starts the drawing. Without motion it is one still frame of the gathered mark. */
export function startBoot(): void {
  const canvas = document.querySelector<HTMLCanvasElement>('#boot canvas')
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return
  const motion = !prefersStill()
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
  for (let i = 0; i < N; i++) {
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
    const gather = motion ? Math.min((now - startedAt) / GATHER_MS, 1) : 1
    const out = leftAt ? Math.min((now - leftAt) / SCATTER_MS, 1) : 0
    // The mark sways a little, as on the site.
    const yaw = motion ? 0.3 * Math.sin(T * 0.21) : 0
    const pitch = motion ? 0.07 * Math.sin(T * 0.33) : 0
    const cy = Math.cos(yaw)
    const sy_ = Math.sin(yaw)
    const cp = Math.cos(pitch)
    const sp = Math.sin(pitch)
    const R = (0.62 * Math.min(h, w * 1.9)) / 2.3
    const ox = w * 0.5
    const oy = h * 0.42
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
      // Gathered from the scattered start; each point then leaves in its own time, picking up speed.
      let e = 1 - (1 - clamp01((gather - late[i]) / 0.5)) ** 3
      const gone = clamp01(out * 1.5 - late[i]) ** 2
      e *= 1 - gone
      const far = 1 + gone * 1.2
      x = sx[i] * far + (x - sx[i] * far) * e
      y = sy[i] * far + (y - sy[i] * far) * e
      z = sz[i] * far + (z - sz[i] * far) * e
      const x1 = x * cy + z * sy_
      const z1 = z * cy - x * sy_
      const y2 = y * cp - z1 * sp
      const z2 = z1 * cp + y * sp
      // 255 is no bucket: a point that has flown past the camera is not drawn.
      if (z2 > FOCAL - 0.5) {
        bucket[i] = 255
        continue
      }
      const s = FOCAL / (FOCAL - z2)
      px[i] = ox + x1 * s * R
      py[i] = oy + y2 * s * R
      bucket[i] = Math.min(5, (lit * (0.72 + 0.28 * s) * (0.25 + 0.75 * e) * 6) | 0)
    }
    ctx.clearRect(0, 0, w, h)
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over'
    ctx.fillStyle = ctx.strokeStyle = dark ? '#fff' : '#0a0a0a'
    const fade = 1 - out ** 3
    const dot = 1.15 * dpr
    for (let b = 0; b < ALPHA.length; b++) {
      ctx.globalAlpha = ALPHA[b] * fade
      ctx.beginPath()
      for (let i = 0; i < N; i++) if (bucket[i] === b) ctx.rect(px[i], py[i], dot, dot)
      ctx.fill()
    }
    // A few points flare, as light does on an edge.
    ctx.globalAlpha = 0.75 * fade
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
    if (motion && canvas.isConnected) requestAnimationFrame(draw)
    else window.removeEventListener('resize', onResize)
  }

  const onResize = () => {
    size()
    if (!motion) draw(performance.now())
  }
  window.addEventListener('resize', onResize)
  size()
  startedAt = last = performance.now()
  draw(startedAt)
}

/**
 * Lets go of the splash: once the mark has gathered, never mid-way, its points scatter and the page
 * shows through. Safe to call more than once.
 */
export function finishBoot(): void {
  const boot = document.getElementById('boot')
  if (!boot || leaving) return
  leaving = true
  const motion = !prefersStill()
  setTimeout(
    () => {
      leftAt = performance.now()
      boot.classList.add('done')
      setTimeout(() => boot.remove(), motion ? SCATTER_MS : 650)
    },
    motion ? Math.max(0, startedAt + HOLD_MS - performance.now()) : 0,
  )
}
