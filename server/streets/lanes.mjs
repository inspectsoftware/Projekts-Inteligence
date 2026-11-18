// The lane builder: roads as they lie on the ground, from what OSM knows of their lanes, by the
// rules a road is laid out by (right-hand traffic, as in the Baltic states):
//  - a carriageway keeps one edge straight where a lane is added or ends; the lane opens or closes
//    on the other side over a taper, not by both edges moving in to the middle;
//  - which side: the turn lanes say (a left-turn lane opens on the left, a right-turn one on the
//    right); a slip road leaves and joins on its own side; else the right, where a lane ends on a
//    Baltic road (sign 1.20 / "joslu sašaurināšanās");
//  - where a slip road leaves or joins, a light wedge between it and the main road (a gore), and the
//    lane that leaves or joins kept apart by a block line;
//  - junctions paved across with rounded kerbs, the lanes carried over them by dotted guides; stop
//    lines at signals; zebras at crossings; turn arrows before a junction; solid lane lines on the
//    approach to it;
//  - a road OSM gives no lanes for drawn plain, as wide as such a street is, with no lines made up;
//  - the islands and hatched areas mapped in OSM on top.
// The look follows the detailed city maps (2GIS at high zoom): one grey, thin paint.
// Input: ways and tagged nodes as scripts/extract-roads.mjs writes them (roads/, read by roads.ts).
// Output: GeoJSON features in lon/lat, each with its kind (carriageway, junction, lane-line, arrow…).

// Lane widths as Baltic city and main roads are built (Latvian design rules: 3.5 m on main streets, 3.25-3.5 m on
// the others, wider single-lane slip roads), metres.
const LANE = { motorway: 3.75, trunk: 3.75, primary: 3.5, secondary: 3.5, tertiary: 3.5, link: 4.25, minor: 3.25 }
/** Kerb to kerb is a little more than the lanes: the gutters along the kerbs, metres. */
const GUTTERS = 0.5
const TAPER = { fast: 60, city: 30, minor: 18 }
/** How far a carriageway takes to drift back to the middle of its OSM line after a lane change, m. */
const SETTLE = 160
// How far back from a fork the block line runs beside a lane of its own that leaves (one there from before), m.
const BLOCK_MOST = 150
// How far on a lane a slip road's traffic joins on is followed to where it closes or leaves again (see joinedLanes), m.
const JOIN_MOST = 800
/** How fast an edge fitted to a mapped island or hatched area may move across, m per m along the road. */
const EASE = 0.2
/** The narrowest a lane is taken to be where two carriageways would share ground (see keepApart), m. */
const NARROWEST = 3
/** How fast a carriageway moved off another one's ground (see keepApart) moves across, m per m along the road. */
const APART = 0.1
const STEP = 2
/** How far a kerb may run back on itself where a slip road is turned to its parent road (out of sight), m. */
const FOLD = 0.3
/** Whether the wedges between roads parting or joining are drawn (islands with chevrons). Off: the roads alone read better for now. */
const DRAW_GORES = false
/** Whether chevrons are painted on the paved gap beside a slip road. Off: no drawings on islands at all. */
const DRAW_CHEVRONS = false
/**
 * The chevrons painted where a slip road parts from its road (or joins it) go on past a lane wide: the paved gap
 * may grow to GORE_LANES lanes, for GORE_ON m past where it was a lane wide, if the two part slowly (at most
 * GORE_SPREAD m wider per m along the road) and that is within GORE_NEAR m of where they meet. A faster parting
 * is a kerbed triangle or a side road's corner; one far from the node, after the two ran side by side a long
 * way, opens onto the ground between two roads (an island, a median): neither paved.
 */
const GORE_LANES = 1.5, GORE_SPREAD = 0.3, GORE_ON = 14, GORE_NEAR = 50
/** Chevrons and stripes in a gore or island, metres apart along the road. */
const CHEVRON = 4

const MAJOR = /^(motorway|trunk)(_link)?$/
/** Roads that meet a road without stopping it going on: it is laid out as one road, they meet it as at a junction. */
const MINOR_SIDE = /^(service|track)$/
const cls = (h) => (h?.endsWith('_link') ? 'link' : h)

// ---- geometry -------------------------------------------------------------------------------

export function projector([w, s, e, n]) {
  const lon0 = (w + e) / 2, lat0 = (s + n) / 2
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180), ky = 110540
  return {
    to: ([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky],
    from: ([x, y]) => [Math.round((x / kx + lon0) * 1e7) / 1e7, Math.round((y / ky + lat0) * 1e7) / 1e7],
  }
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]]
const len = (a) => Math.hypot(a[0], a[1])
const lerp = (a, b, t) => a + (b - a) * t
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t))

/** A line sampled every STEP metres: points, unit tangents, and the distance of each along it. */
function sample(pts) {
  const out = { p: [], t: [], s: [] }
  let total = 0
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1], d = sub(b, a), l = len(d)
    if (l < 1e-6) continue
    const u = [d[0] / l, d[1] / l]
    for (let x = 0; x < l; x += STEP) {
      out.p.push([a[0] + u[0] * x, a[1] + u[1] * x]); out.t.push(u); out.s.push(total + x)
    }
    total += l
  }
  const last = pts[pts.length - 1]
  out.p.push(last); out.t.push(out.t[out.t.length - 1] ?? [1, 0]); out.s.push(total)
  // Tangents smoothed over the neighbours, so a bend's offset lines do not kink.
  out.t = out.t.map((_, i) => {
    let x = 0, y = 0
    for (let j = Math.max(0, i - 2); j <= Math.min(out.t.length - 1, i + 2); j++) {
      x += out.t[j][0]
      y += out.t[j][1]
    }
    const l = Math.hypot(x, y) || 1
    return [x / l, y / l]
  })
  out.length = total
  return out
}
/** The point `off` metres right of a sampled line at sample i. */
const right = (sm, i, off) => [sm.p[i][0] + sm.t[i][1] * off, sm.p[i][1] - sm.t[i][0] * off]
const heading = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0])
const turn = (h1, h2) => {
  let d = h2 - h1
  while (d > Math.PI) d -= 2 * Math.PI
  while (d < -Math.PI) d += 2 * Math.PI
  return d
}

// ---- lanes from tags --------------------------------------------------------------------------

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v))
function laneWidth(tags) {
  const w = num(tags.width), n = num(tags.lanes)
  if (w && n && w / n > 2.5 && w / n < 4.5) return w / n
  const c = cls(tags.highway)
  return LANE[c] ?? LANE.minor
}
/** How wide a street OSM gives no lanes for is, kerb to kerb, two-way; and one-way. Metres. */
const PLAIN = { primary: 10, secondary: 9, tertiary: 8, unclassified: 6.5, residential: 6.5, living_street: 5, road: 6, service: 4, trunk: 10, primary_link: 7, secondary_link: 7, tertiary_link: 6.5, trunk_link: 7, motorway_link: 7 }
const PLAIN_ONEWAY = { primary: 7.5, secondary: 7, tertiary: 6.5, unclassified: 4.5, residential: 4.5, living_street: 4, service: 3.5, primary_link: 5, secondary_link: 5, tertiary_link: 5, trunk_link: 5, motorway_link: 5, trunk: 8 }
const parseTurns = (v) => (v ? v.split('|').map((l) => (l || 'none').split(';')) : null)

/** The two directions a way is driven in, or one: lanes, turn lanes and placement for each. */
function halvesOf(seg) {
  const t = seg.tags
  const roundabout = t.junction === 'roundabout' || t.junction === 'circular'
  let oneway = t.oneway === 'yes' || t.oneway === '1' || t.oneway === '-1' || roundabout || /^motorway(_link)?$/.test(t.highway)
  if (t.oneway === 'no') oneway = false
  const lanes = num(t.lanes)
  const both = num(t['lanes:both_ways']) ?? 0
  // Whether OSM says anything of its lanes: a road it does not is drawn plain, with no lines made up,
  // and as wide as such a street is (a yard road is not two 3 m lanes).
  const known = lanes != null || t['lanes:forward'] != null || t['lanes:backward'] != null || !!(t['turn:lanes'] ?? t['turn:lanes:forward'] ?? t['turn:lanes:backward'])
  const plainWidth = num(t.width) ?? PLAIN[t.highway] ?? 6
  const w = known ? laneWidth(t) : oneway ? Math.min(plainWidth, PLAIN_ONEWAY[t.highway] ?? 3.5) : plainWidth / 2
  const out = []
  if (oneway) {
    // No lane count but turn lanes: as many lanes as those.
    // Turn lanes say more than a lane count: where they count more lanes, they are right (the count was left behind when a lane was added).
    const turnCount = t['turn:lanes'] ? t['turn:lanes'].split('|').length : 0
    const n = Math.max(lanes ?? (turnCount || (t.highway === 'motorway' ? 2 : 1)), turnCount)
    const reverse = t.oneway === '-1'
    out.push({ dir: reverse ? -1 : 1, n: Math.max(1, n), w, turns: parseTurns(t['turn:lanes']), twoWay: false, centre: 0, placement: t.placement })
  } else {
    let f = num(t['lanes:forward']) ?? (lanes == null && t['turn:lanes:forward'] ? t['turn:lanes:forward'].split('|').length : null)
    let b = num(t['lanes:backward']) ?? (lanes == null && t['turn:lanes:backward'] ? t['turn:lanes:backward'].split('|').length : null)
    const total = lanes != null ? lanes - both : null
    if (f == null && b == null) f = b = total != null ? Math.max(1, Math.floor(total / 2)) : 1
    else if (f == null) f = Math.max(1, (total ?? b * 2) - b)
    else if (b == null) b = Math.max(1, (total ?? f * 2) - f)
    // Each direction to the right of the line, the shared turn lane (if any) between them.
    out.push({ dir: 1, n: f, w, turns: parseTurns(t['turn:lanes:forward'] ?? (t['turn:lanes'] && !b ? t['turn:lanes'] : null)), twoWay: true, centre: both ? w / 2 : 0, opposite: b })
    out.push({ dir: -1, n: b, w, turns: parseTurns(t['turn:lanes:backward']), twoWay: true, centre: both ? w / 2 : 0, opposite: f })
  }
  for (const h of out) {
    h.seg = seg
    h.tags = t
    h.known = known
    h.roundabout = roundabout
    h.pts = h.dir === 1 ? seg.pts : [...seg.pts].reverse()
    h.nodes = h.dir === 1 ? seg.nodes : [...seg.nodes].reverse()
    h.from = h.nodes[0]
    h.to = h.nodes[h.nodes.length - 1]
    h.sm = sample(h.pts)
    // Where the carriageway lies, before any lane change: its middle off the line, and its width.
    // Kerb to kerb: the lanes, and the gutters at the kerbs (half each side for a two-way road's half).
    h.width = h.n * h.w + (h.known ? (h.twoWay ? GUTTERS / 2 : GUTTERS) : 0)
    if (h.twoWay) h.mid = h.centre + h.width / 2
    else {
      h.mid = 0
      // placement=right_of:1 etc.: the line is at that lane's edge, not the carriageway's middle.
      const m = /^(left_of|right_of|middle_of):(\d+)$/.exec(h.placement ?? '')
      if (m) {
        const k = Number(m[2])
        const at = m[1] === 'left_of' ? (k - 1) * h.w : m[1] === 'right_of' ? k * h.w : (k - 0.5) * h.w
        h.mid = h.width / 2 - at
      }
    }
    h.hStart = heading(h.pts[0], h.pts[Math.min(1, h.pts.length - 1)])
    h.hEnd = heading(h.pts[h.pts.length - 2] ?? h.pts[0], h.pts[h.pts.length - 1])
    h.start = null // {left, width, anchor: -1|1} the carriageway must start with
    h.end = null
    h.trim0 = 0
    h.trim1 = 0
  }
  return out
}

/** Ways cut at every node another way shares, so each piece runs junction to junction. */
function split(ways) {
  const uses = new Map()
  for (const w of ways) for (const n of w.nodes) uses.set(n, (uses.get(n) ?? 0) + 1)
  const segs = []
  for (const w of ways) {
    let a = 0
    for (let i = 1; i < w.nodes.length; i++) {
      if (i === w.nodes.length - 1 || uses.get(w.nodes[i]) > 1) {
        segs.push({ id: `${w.id}:${a}`, tags: w.tags, nodes: w.nodes.slice(a, i + 1), pts: w.xy.slice(a, i + 1), lonlat: w.coords.slice(a, i + 1) })
        a = i
      }
    }
  }
  return segs
}

// ---- the rules at each node -----------------------------------------------------------------------

/** How many of a direction's lanes are only for turning left, counted from the left; and right, from the right. */
function turnOnly(turns) {
  if (!turns) return { left: 0, right: 0 }
  const isL = (d) => d.every((x) => /left|reverse/.test(x))
  const isR = (d) => d.every((x) => /right/.test(x))
  let left = 0, right = 0
  while (left < turns.length && isL(turns[left])) left++
  while (right < turns.length && isR(turns[turns.length - 1 - right])) right++
  return { left, right }
}

/** Left and right edge of a half where it meets a node, from its own lanes: [left, right], right positive. */
const edgesAt = (h) => [h.mid - h.width / 2, h.mid + h.width / 2]

/**
 * A piece that parts from a road (at = 'start') or joins one (at = 'end') at an angle: its cross-sections
 * there are turned by that angle, so at the node it is the road's own (heading t) and its kerbs go on from
 * the road's instead of starting turned (a kerb step, a notch of ground between them); the turn eases off
 * over a taper, each sample keeping its own bend. Half as much, or none, where it would fold a kerb
 * (at its ends' offsets) back on itself.
 */
function alignTo(h, t, at) {
  const { sm } = h
  const own = sm.t, ends = at === 'start' ? h.start : h.end
  const D = Math.min(MAJOR.test(h.tags.highway) ? TAPER.fast : TAPER.city, sm.length)
  const near = (i) => (at === 'start' ? sm.s[i] : sm.length - sm.s[i])
  const end = at === 'start' ? own[0] : own[own.length - 1]
  const by = turn(Math.atan2(end[1], end[0]), Math.atan2(t[1], t[0]))
  // Each kerb off the line by what is held at the end: all along, or (`frac`, see heldFrac) where the profile will
  // put it, coming back to the line's own edge as fast as the line moves out from under the held edge.
  const kerbsBy = (frac) => [ends.left, ends.left + ends.width].map((off, k) => {
    const own = h.mid + ((k ? 1 : -1) * h.width) / 2
    return (i) => off + (own - off) * (frac?.[i] ?? 0)
  })
  let kerbs = kerbsBy(null)
  const folds = () => {
    // How far a kerb runs back at worst: short samples where OSM vertices crowd fold back by a few cm unseen.
    let worst = 0
    for (const off of kerbs) {
      for (let i = 1; i < sm.p.length; i++) {
        if (near(i) > D + STEP && near(i - 1) > D + STEP) continue
        const a = right(sm, i - 1, off(i - 1)), b = right(sm, i, off(i)), d = sub(sm.p[i], sm.p[i - 1])
        worst = Math.max(worst, -((b[0] - a[0]) * d[0] + (b[1] - a[1]) * d[1]) / (len(d) || 1))
      }
    }
    return worst
  }
  const turned = (k) => own.map((o, i) => {
    const a = Math.atan2(o[1], o[0]) + k * by * (1 - smooth(near(i) / D))
    return [Math.cos(a), Math.sin(a)]
  })
  // Kept: its kerbs there are set out square to the road's heading, not its own (see kerb).
  const keep = () => ((h.turned ??= {})[at] = D)
  // Where the profile brings the kerbs back to the line, the whole turn if it folds neither of them where they will
  // be further than FOLD (OSM's crowded vertices: kerbs that fold nowhere before the turn have none, so a few cm).
  if (ends.frac) {
    kerbs = kerbsBy(ends.frac)
    const before = folds()
    sm.t = turned(1)
    if (folds() <= before + (before > 0.05 ? FOLD : FOLD / 3)) return keep()
    sm.t = own
    kerbs = kerbsBy(null)
  }
  // Else judged as if held off all along: the whole turn or half, if it folds a kerb no more than FOLD further.
  const before = folds()
  for (const k of [1, 0.5]) {
    sm.t = turned(k)
    if (folds() <= before + FOLD) return keep()
  }
  sm.t = own
}

/**
 * Where a piece's end is held off its own line (a slip road's kerb on its parent road's at a fork or a join): how far its
 * line has moved out from under the held edge, toward it, as a share of how far it is held off (the most so far, from
 * that end), at each sample; 1 where the line has caught up with the edge, which then goes on along the line.
 */
function heldFrac(h, at, t) {
  const c = h[at], held = c.anchor < 0 ? c.left : c.left + c.width
  const own = c.anchor < 0 ? h.mid - h.width / 2 : h.mid + h.width / 2
  const need = Math.abs(held - own), dir = Math.sign(held - own)
  if (need < 0.1) return
  const n = h.sm.p.length, C = h.sm.p[at === 'start' ? 0 : n - 1], frac = new Array(n)
  for (let k = 0, most = 0; k < n; k++) {
    const i = at === 'start' ? k : n - 1 - k, d = sub(h.sm.p[i], C)
    most = Math.max(most, dir * (d[0] * t[1] - d[1] * t[0]))
    frac[i] = Math.min(1, most / need)
  }
  c.frac = frac
}

/**
 * Which side a one-way road going on with more or fewer lanes changes on, +1 right, -1 left: the wider piece's
 * turn lanes (a turn lane opens on its side; a lane marked to merge left ends on the right, and the mirror);
 * else, on a slip road, its gore's side; else the right.
 */
function changeSide(a, b, outOf) {
  let wide = b.n > a.n ? b : a
  // A lane gained with no turn:lanes there: the same road further on (as many lanes, past any service road meeting
  // it) may say which lane it is, the one it later merges away (merge_to_*) being the one gained here.
  for (let cur = b, d = 0; outOf && b.n > a.n && !wide.turns && d < 400; d += cur.sm.length) {
    const next = (outOf.get(cur.to) ?? []).filter((h) => h.nodes.length > 1 && !h.twoWay && h.seg !== cur.seg && !MINOR_SIDE.test(h.tags.highway))
    if (next.length !== 1 || next[0].n !== b.n || Math.abs(turn(cur.hEnd, next[0].hStart)) > (35 * Math.PI) / 180) break
    cur = next[0]
    if (cur.turns) wide = { ...b, turns: cur.turns }
  }
  const extra = Math.abs(b.n - a.n)
  const t = turnOnly(wide.turns)
  const ends = wide.turns ? { right: wide.turns.slice(-extra).every((d) => d.includes('merge_to_left')), left: wide.turns.slice(0, extra).every((d) => d.includes('merge_to_right')) } : {}
  const gore = a.goreSide ?? b.goreSide
  return ends.right ? 1 : ends.left ? -1 : t.left >= extra && t.right < extra ? -1 : t.right >= extra ? 1 : gore ?? 1
}

/**
 * Where a one-way road goes on (its OSM line on through the node) with more or fewer lanes, or a
 * slip road leaves or joins it, OSM draws one line along it, not one in the middle of each piece: the edge away
 * from the change runs straight on. Each such piece is put beside its line (`mid`) by as much as keeps that edge
 * where the longest piece of the road has it, instead of the edge settling back to the middle of each piece's
 * line (a kerb wobbling across by a lane's width every few hundred metres). At most half a lane off its line.
 */
function holdThrough(nodes, into, outOf) {
  const ON = (35 * Math.PI) / 180
  const ties = new Map()
  const tie = (p, q, anchor) => {
    if (p.placement || q.placement || Math.abs(turn(p.hEnd, q.hStart)) > ON) return
    for (const [x, y] of [[p, q], [q, p]]) {
      if (!ties.has(x)) ties.set(x, [])
      ties.get(x).push([y, anchor])
    }
  }
  for (const node of nodes) {
    const ins = (into.get(node) ?? []).filter((h) => h.nodes.length > 1 && !h.twoWay && !h.roundabout)
    const outs = (outOf.get(node) ?? []).filter((h) => h.nodes.length > 1 && !h.twoWay && !h.roundabout)
    // Only a slip road on the right holds the left edge straight on: one leaving or joining on the left (a U-turn
    // across the median) is left to the rules below, or the carriageway steps where the crossover meets it.
    if (ins.length === 1 && outs.length === 2) {
      const a = ins[0]
      const [m, r] = [...outs].sort((p, q) => Math.abs(turn(a.hEnd, p.hStart)) - Math.abs(turn(a.hEnd, q.hStart)))
      if (Math.abs(turn(a.hEnd, r.hStart)) < (60 * Math.PI) / 180 && turn(m.hStart, r.hStart) < 0) tie(a, m, -1)
    } else if (ins.length === 2 && outs.length === 1) {
      const b = outs[0]
      const [m, r] = [...ins].sort((p, q) => Math.abs(turn(p.hEnd, b.hStart)) - Math.abs(turn(q.hEnd, b.hStart)))
      if (Math.abs(turn(r.hEnd, b.hStart)) < (60 * Math.PI) / 180 && turn(m.hEnd, r.hEnd) > 0) tie(m, b, -1)
    } else if (ins.length === 1 && outs.length === 1 && ins[0].seg !== outs[0].seg && [...into.get(node), ...outOf.get(node)].filter((h) => !(MINOR_SIDE.test(h.tags.highway) && MAJOR.test(ins[0].tags.highway) && MAJOR.test(outs[0].tags.highway))).length === 2) {
      // (a service road or track meeting it there does not stop the road going on)
      const [a, b] = [ins[0], outs[0]]
      tie(a, b, a.n === b.n ? 0 : -changeSide(a, b, outOf))
    }
  }
  const fixed = new Set()
  for (const root of [...ties.keys()].sort((p, q) => q.sm.length - p.sm.length)) {
    if (fixed.has(root)) continue
    fixed.add(root)
    for (const queue = [root]; queue.length; ) {
      const p = queue.shift()
      for (const [q, anchor] of ties.get(p)) {
        if (fixed.has(q)) continue
        // the held edge (left for anchor -1, right for +1; both for 0) where p has it
        const mid = p.mid - (anchor * (q.width - p.width)) / 2
        if (Math.abs(mid) > q.w / 2 + 0.3) continue
        q.mid = mid
        fixed.add(q)
        queue.push(q)
      }
    }
  }
}

function rules(halves, nodeTags) {
  const into = new Map(), outOf = new Map()
  for (const h of halves) {
    if (!into.has(h.to)) into.set(h.to, [])
    if (!outOf.has(h.from)) outOf.set(h.from, [])
    into.get(h.to).push(h)
    outOf.get(h.from).push(h)
  }
  const nodes = new Set([...into.keys(), ...outOf.keys()])
  const junctions = []
  const gores = []
  // Where a road just goes on (with as many lanes or not): the two pieces, for the lane links.
  const conts = []
  // A slip road's gore side: the side its gore (and the road it leaves or joins) is on, -1 left, +1 right.
  // Carried along the slip road through the nodes where it only goes on, so a lane it gains or loses
  // on the way opens or closes on that side, the gore's island filling the room (see the lane change below).
  const onlyOn = (node) => {
    const i = (into.get(node) ?? []).filter((h) => h.nodes.length > 1), o = (outOf.get(node) ?? []).filter((h) => h.nodes.length > 1)
    return i.length === 1 && o.length === 1 && i[0].seg !== o[0].seg && !i[0].twoWay && !o[0].twoWay && Math.abs(turn(i[0].hEnd, o[0].hStart)) < (35 * Math.PI) / 180 ? [i[0], o[0]] : null
  }
  const carry = (h, side, forward) => {
    // The piece that meets the gore itself knows which end does.
    h.goreAt ??= forward ? 'start' : 'end'
    for (let cur = h, dist = 0; cur && dist < 400; ) {
      cur.goreSide ??= side
      dist += cur.sm.length
      const p = onlyOn(forward ? cur.to : cur.from)
      cur = p ? (forward ? p[1] : p[0]) : null
    }
  }
  for (const node of nodes) {
    const ins = (into.get(node) ?? []).filter((h) => h.nodes.length > 1 && !h.twoWay)
    const outs = (outOf.get(node) ?? []).filter((h) => h.nodes.length > 1 && !h.twoWay)
    if (ins.length === 1 && outs.length === 2) {
      const a = ins[0]
      const [m, r] = [...outs].sort((p, q) => Math.abs(turn(a.hEnd, p.hStart)) - Math.abs(turn(a.hEnd, q.hStart)))
      if (Math.abs(turn(a.hEnd, r.hStart)) < (60 * Math.PI) / 180) {
        const s = turn(m.hStart, r.hStart) < 0 ? -1 : 1
        carry(r, s, true)
        // The main road, past where a slip road leaves it, gains a lane on the side away from it.
        carry(m, s, true)
      }
    } else if (ins.length === 2 && outs.length === 1) {
      const b = outs[0]
      const [m, r] = [...ins].sort((p, q) => Math.abs(turn(p.hEnd, b.hStart)) - Math.abs(turn(q.hEnd, b.hStart)))
      if (Math.abs(turn(r.hEnd, b.hStart)) < (60 * Math.PI) / 180) {
        const s = turn(m.hEnd, r.hEnd) > 0 ? -1 : 1
        carry(r, s, false)
        // Before a slip road joins, the main road loses a lane on the side it joins on.
        carry(m, -s, false)
      }
    }
  }
  holdThrough(nodes, into, outOf)
  for (const node of nodes) {
    const ins = (into.get(node) ?? []).filter((h) => h.nodes.length > 1)
    const outs = (outOf.get(node) ?? []).filter((h) => h.nodes.length > 1)
    const segs = new Set([...ins, ...outs].map((h) => h.seg))
    if (segs.size < 2) continue
    // Which goes on from which: the least turn, and not back along itself.
    const pairs = []
    for (const a of ins) for (const b of outs) {
      if (a.seg === b.seg) continue
      const d = Math.abs(turn(a.hEnd, b.hStart))
      pairs.push({ a, b, d, name: (a.tags.name ?? a.tags.ref) === (b.tags.name ?? b.tags.ref) })
    }
    pairs.sort((p, q) => p.d - q.d + (q.name - p.name) * 0.2)
    const usedA = new Set(), usedB = new Set(), cont = []
    for (const p of pairs) {
      if (p.d > (35 * Math.PI) / 180 || usedA.has(p.a) || usedB.has(p.b)) continue
      usedA.add(p.a); usedB.add(p.b); cont.push(p)
    }
    const oneWayOnly = [...ins, ...outs].every((h) => !h.twoWay)
    // A side street (two-way) meeting a fork or a join square-on does not stop the slip road parting or joining
    // there: the one-way roads are laid out as a fork (or a join), and the side street meets them as at a junction.
    const oneIns = ins.filter((h) => !h.twoWay), oneOuts = outs.filter((h) => !h.twoWay)
    const ref = oneIns.length === 1 ? oneIns[0].hEnd : oneOuts.length === 1 ? oneOuts[0].hStart : null
    const square = ref != null && [...ins, ...outs].every((h) => !h.twoWay || Math.abs(Math.sin(turn(ref, ins.includes(h) ? h.hEnd : h.hStart))) > 0.85)
    const sharp = [...ins, ...outs].some((h) => !cont.some((p) => p.a === h || p.b === h))
    const ring = [...ins, ...outs].some((h) => h.roundabout)
    // A service road or track meeting a one-way road that just goes on: the road still goes on (a lane it gains
    // or loses there opens or closes on one side), the service road meets it as at a junction.
    const inPair = (h) => cont.some((p) => p.a === h || p.b === h)
    const sideOnly = sharp && !ring && cont.length === 1 && !cont[0].a.twoWay && !cont[0].b.twoWay && MAJOR.test(cont[0].a.tags.highway) && MAJOR.test(cont[0].b.tags.highway) &&
      [...ins, ...outs].every((h) => inPair(h) || MINOR_SIDE.test(h.tags.highway))

    // A slip road leaving: one in, the main road on, the slip road off to its side at a small angle.
    if ((oneWayOnly || square) && oneIns.length === 1 && oneOuts.length === 2 && !ring) {
      const a = oneIns[0]
      const [m, r] = oneOuts.sort((p, q) => Math.abs(turn(a.hEnd, p.hStart)) - Math.abs(turn(a.hEnd, q.hStart)))
      if (Math.abs(turn(a.hEnd, r.hStart)) < (60 * Math.PI) / 180) {
        const side = turn(m.hStart, r.hStart) < 0 ? 1 : -1 // the slip road to the right of the main one: +1
        const [L, R] = edgesAt(a)
        const nm = Math.min(m.n, a.n), nr = Math.max(0, a.n - nm)
        // The lane that leaves with the slip road is kept apart by a block line before it goes (see the lane lines).
        if (nr) a.block = { kLeft: side > 0 ? nm : nr, at: 'end' }
        // The leaving lanes take the road's own outer kerb with them, then narrow to the slip road's own width.
        const wr = nr ? R - L - nm * a.w : r.n * r.w
        if (side > 0) {
          m.start = { left: L, width: nm * m.w, anchor: -1 }
          r.start = { left: L + nm * a.w, width: wr, anchor: -1 }
        } else {
          m.start = { left: R - nm * m.w, width: nm * m.w, anchor: 1 }
          r.start = { left: R - nm * a.w - wr, width: wr, anchor: 1 }
        }
        // No lane of its own before the fork: the leaving traffic's lane opens beside the road's (the mirror of
        // the joining traffic's after a join, below) and leaves with the slip road, the road's kerb flaring out
        // into the slip road's outer one instead of the slip road starting square beside it (a step, a slab of
        // asphalt sticking out). It opens over the slip road's own taper: a short one into a side road.
        // Only on the kerb side, and never on a bridge or in a tunnel: a link with no lane of its own leaving to the
        // left is a crossover through the median or a U-turn (a real left-turn pocket has its lanes mapped), and a
        // deck has no ground beside it to open into.
        const deck = (h) => (h.tags.bridge && h.tags.bridge !== 'no') || (h.tags.tunnel && h.tags.tunnel !== 'no') || Number(h.tags.layer ?? 0) !== 0
        if (!nr && !a.end && side > 0 && !deck(a)) {
          const t = MAJOR.test(r.tags.highway) ? TAPER.fast : /^(primary|secondary)/.test(r.tags.highway) ? TAPER.city : TAPER.minor
          a.end = { left: side > 0 ? L : R - nm * a.w - wr, width: nm * a.w + wr, anchor: side > 0 ? -1 : 1, taper: t, opens: true }
          a.block = { kLeft: side > 0 ? nm : r.n, at: 'end', taper: true }
        }
        heldFrac(r, 'start', a.sm.t[a.sm.t.length - 1])
        for (const h of [m, r]) alignTo(h, a.sm.t[a.sm.t.length - 1], 'start')
        gores.push({ kind: 'diverge', main: m, slip: r, side, from: a, nm })
        // A slip road (a link road, or a lesser one-way road beside the main one, as a frontage road) parting at
        // a slant, at no junction: the lanes that turn towards it leave with it, and paint has the slanting exit
        // arrow for them, though OSM may say right (or left). A turn the other way is for a junction further on,
        // and keeps its arrow; so does one the slip road's own lanes make again close by (a turn lane parting
        // just before its junction: a slip road too short for arrows of its own, turning off where it ends with
        // nothing going straight on), or one towards a street that also turns off on the slip road's side here.
        // A slip road long enough for its own arrows, or one that runs on, is an exit whatever its lanes do later.
        const link = (h) => /_link$/.test(h.tags.highway)
        const rank = (h) => ['residential', 'unclassified', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway'].indexOf(h.tags.highway.replace(/_link$/, ''))
        // (a service road is not one: a way into a yard or a car park, whatever its angle)
        const lesser = (p, q) => (link(p) && !link(q)) || (link(p) === link(q) && p.tags.highway !== 'service' && rank(p) < rank(q))
        const exit = lesser(m, r) ? -side : side, slip = exit === side ? r : m, main = slip === r ? m : r
        const same = exit > 0 ? /^(right|sharp_right)$/ : /^(left|sharp_left)$/
        const runsOn = (outOf.get(slip.to) ?? []).some((h) => h.seg !== slip.seg && h.nodes.length > 1 && Math.abs(turn(slip.hEnd, h.hStart)) < (35 * Math.PI) / 180)
        const again = slip.sm.length <= 40 && !runsOn && slip.turns?.some((dirs) => dirs.some((d) => same.test(d)))
        if ((link(slip) || lesser(slip, main)) && !again && !outs.some((h) => h !== m && h !== r && turn(a.hEnd, h.hStart) * exit < 0)) a.exits = exit
        // A side street there too: it meets the fork as at a junction (cut back, the middle paved; see below).
        if (oneWayOnly) continue
      }
    }
    // A slip road joining: the mirror of the above.
    if ((oneWayOnly || square) && oneIns.length === 2 && oneOuts.length === 1 && !ring) {
      const b = oneOuts[0]
      const [m, r] = oneIns.sort((p, q) => Math.abs(turn(p.hEnd, b.hStart)) - Math.abs(turn(q.hEnd, b.hStart)))
      if (Math.abs(turn(r.hEnd, b.hStart)) < (60 * Math.PI) / 180) {
        // A slip road joining from the right comes in turned left of the main road (anticlockwise): +1.
        const side = turn(m.hEnd, r.hEnd) > 0 ? 1 : -1
        const [L, R] = edgesAt(b)
        const nm = Math.min(m.n, b.n), nr = Math.max(0, b.n - nm)
        // The joining traffic's lane, beside the main road after the merge, behind a block line while it closes. Not
        // where the road has a lane for it all along (as many lanes on as come in, or some of them): it carries on.
        if (!nr) b.block = { kLeft: side > 0 ? nm : r.n, at: 'start', taper: true }
        // Where it does, the lanes it joins on may still be its own for a way: see joinedLanes.
        else b.joined = { side, kLeft: side > 0 ? nm : nr }
        // The joining lanes come in to the road's own outer kerb.
        const wr = nr ? R - L - nm * b.w : r.n * r.w
        if (side > 0) {
          m.end = { left: L, width: nm * m.w, anchor: -1 }
          r.end = { left: L + nm * b.w, width: wr, anchor: -1 }
          // No lane of its own after the merge: the joining traffic's lane opens beside the main road and closes on its right.
          if (!nr) b.start = { left: L, width: b.width + r.n * r.w, anchor: -1 }
        } else {
          // Where the road has lanes for the joining ones and its lines are counted from its left kerb (see profile),
          // the gutter is in its right-hand lane: the main road's lanes come in up to the line between the joining
          // lanes and its own, so the line beside them runs straight on and does not jog a gutter's width at the
          // join. (A slip road with more lanes than go on is squeezed in as before: no line goes on from between them.)
          const fromLeft = nr && r.n <= nr && !(b.end?.anchor > 0 && Math.abs(b.end.width - b.width) > 0.1) && !(b.start?.anchor > 0)
          const wl = fromLeft ? nr * b.w : wr
          m.end = fromLeft ? { left: L + wl, width: R - L - wl, anchor: 1 } : { left: R - nm * m.w, width: nm * m.w, anchor: 1 }
          r.end = { left: R - nm * b.w - wr, width: wl, anchor: 1 }
          if (!nr) b.start = { left: L - r.n * r.w, width: b.width + r.n * r.w, anchor: 1 }
        }
        heldFrac(r, 'end', b.sm.t[0])
        for (const h of [m, r]) alignTo(h, b.sm.t[0], 'end')
        gores.push({ kind: 'merge', main: m, slip: r, side, to: b, nm })
        // A side street there too: it meets the fork as at a junction (cut back, the middle paved; see below).
        if (oneWayOnly) continue
      }
    }
    // A two-way road parting into two one-way carriageways (or two joining into one): each direction goes on.
    const parts = segs.size === 3 && cont.length === 2 && cont.every((p) => p.a.twoWay !== p.b.twoWay)
    // A road going on with more or fewer lanes: one edge straight, the lane opens or closes on the other.
    if ((!sharp || sideOnly) && cont.length && (segs.size === 2 || parts || sideOnly)) {
      for (const { a, b } of cont) {
        conts.push({ a, b })
        if (a.twoWay !== b.twoWay) {
          // The carriageway starts (or ends) where the two-way road's half is, its outer kerb held there while its
          // own line moves out from under it to the carriageway's middle (`frac`: how far it has, at each sample).
          const [h, o] = a.twoWay ? [a, b] : [b, a]
          const need = Math.abs(h.mid + h.width / 2 - (o.mid + o.width / 2)) || 1
          const n = o.sm.p.length, C = o.sm.p[a.twoWay ? 0 : n - 1], t = a.twoWay ? h.sm.t[h.sm.t.length - 1] : h.sm.t[0]
          const frac = new Array(n)
          for (let k = 0, most = 0; k < n; k++) {
            const i = a.twoWay ? k : n - 1 - k, d = sub(o.sm.p[i], C)
            most = Math.max(most, Math.abs(d[0] * t[1] - d[1] * t[0]))
            frac[i] = Math.min(1, most / need)
          }
          o[a.twoWay ? 'start' : 'end'] = { left: h.mid - h.width / 2, width: h.width, anchor: 1, frac }
          // Its cross-sections at the node are the two-way road's, so a line bent there does not fold its outer kerb.
          alignTo(o, t, a.twoWay ? 'start' : 'end')
          continue
        }
        if (a.n === b.n) {
          // Placed beside its line apart from the piece before (or one the pass above could not place): taper across.
          if (Math.abs(a.mid - b.mid) > 0.01) b.start = { left: a.mid - a.width / 2, width: a.width, anchor: -1 }
          continue
        }
        const [La, Ra] = edgesAt(a)
        // Which side the change is on (see changeSide); a two-way road's, the right.
        const gore = a.goreSide ?? b.goreSide
        const side = a.twoWay ? 1 : changeSide(a, b, outOf)
        const anchor = -side
        // A slip road one lane short between its gore and here, on the gore's side: it runs its own lanes
        // to here, the island beside them (between them and the other road's) reaching to here; here the
        // lane it gains begins, whole, where the island ends. Its edge away from the island holds.
        const narrow = b.n > a.n ? a : b
        const touches = gore === side && !a.twoWay && narrow.goreAt === (narrow === a ? 'start' : 'end') && narrow.sm.length < 200
        if (touches) {
          narrow.islandTo = true
          // A lane ended by paint (turn:lanes merge_to_*, on the gore's side) is not ground: its room is hatched
          // on to the gore, one surface with the road, the lanes' kerb where the lane was (see the gaps below).
          const wide = narrow === a ? b : a, extra = wide.n - narrow.n
          const merged = wide.turns?.length === wide.n && (side < 0 ? wide.turns.slice(0, extra).every((d) => d.includes('merge_to_right')) : wide.turns.slice(-extra).every((d) => d.includes('merge_to_left')))
          if (merged) narrow.hatched = { side, width: wide.width - narrow.width, wide, at: narrow === b ? 'start' : 'end' }
          const held = anchor < 0 ? La : Ra
          // The lane opens out of the one beside it (or closes into it) over 20 m, at the island's end.
          if (narrow === b) {
            a.end = { left: anchor < 0 ? held : held - b.width, width: b.width, anchor, taper: 20 }
            b.start = { left: anchor < 0 ? held : held - b.width, width: b.width, anchor }
          } else b.start = { left: anchor < 0 ? held : held - a.width, width: a.width, anchor, taper: 20 }
          continue
        }
        if (b.n > a.n) b.start = { left: anchor < 0 ? La : Ra - a.width, width: a.width, anchor, adds: side }
        else {
          a.end = { left: anchor < 0 ? La : Ra - b.n * a.w, width: b.n * b.w, anchor, drops: side }
          b.start = { left: anchor < 0 ? La : Ra - b.width, width: b.width, anchor, dropped: side }
        }
      }
      if (!sideOnly) continue
    }
    if (segs.size === 2 && !sharp) continue
    // A junction: every road into it cut back to the edge of the widest crossing it, the middle paved.
    const ends = [...ins.map((h) => ({ h, at: 1 })), ...outs.map((h) => ({ h, at: 0 }))]
    const halfWidth = (h) => (h.twoWay ? h.centre + Math.max(h.width, h.opposite * h.w) : h.width / 2 + Math.abs(h.mid))
    for (const e of ends) {
      if (e.h.roundabout) continue
      let d = 0
      for (const o of ends) {
        if (o.h.seg === e.h.seg) continue
        const ang = Math.abs(Math.sin(turn(e.at ? e.h.hEnd : e.h.hStart, o.at ? o.h.hEnd : o.h.hStart)))
        if (ang < 0.25) continue
        d = Math.max(d, halfWidth(o.h) / Math.max(ang, 0.5) + 1.5)
      }
      d = Math.min(d, 30, e.h.sm.length * 0.45)
      if (e.at) e.h.trim1 = Math.max(e.h.trim1, d)
      else e.h.trim0 = Math.max(e.h.trim0, d)
    }
    junctions.push({ node, ends, cont, signals: nodeTags.get(node)?.highway === 'traffic_signals' })
  }
  return { junctions, gores, conts }
}

// ---- the carriageway along a half ------------------------------------------------------------------

/**
 * How much road a lane change or a slip road's lane has to open or close in (`room` on h.start / h.end): a
 * piece cut short a few metres on (by a crossing, another way, a lane count) does not squeeze it in there.
 * Into a junction the width may run on unfinished (the junction is paved to whatever edges meet it); into the next
 * piece of the same road, as wide and with no change of its own there, it is handed on as that one's start
 * (or end), `from` metres into the change; elsewhere it is done by the node. The held edge is back on the
 * road's own line within the piece the constraint was set on (`reach`), as before: a slip road held to its
 * parent's kerb does not drift off its own line for a long way. Runs after laneGraph, which
 * must see only the constraints rules() set.
 */
function handOn(halves, conts) {
  const same = (a, b) => a.n === b.n && a.twoWay === b.twoWay && Math.abs(a.width - b.width) < 0.01 && Math.abs(a.mid - b.mid) < 0.01
  for (const { a, b } of conts) if (same(a, b) && !a.end && !b.start) { a.next = b; b.prev = a }
  const L = (h) => (h.tags.highway && MAJOR.test(h.tags.highway) ? TAPER.fast : /^(primary|secondary)/.test(h.tags.highway) ? TAPER.city : TAPER.minor)
  for (const [at, on, trim] of [['start', 'next', 'trim1'], ['end', 'prev', 'trim0']]) {
    for (const h of halves) {
      if (!h[at] || h[at].from != null) continue
      const c = (h[at] = { ...h[at], taper: h[at].taper ?? L(h), from: 0 })
      const chain = [h]
      let d = h.sm.length
      // A lane opening is not handed on onto a piece of another level: it stops at the foot of a bridge or the
      // mouth of a tunnel, and opens in what room is left on this side of it.
      const lv = (x) => `${x.tags.bridge ?? 'no'}|${x.tags.tunnel ?? 'no'}|${x.tags.layer ?? 0}`
      for (let cur = h; d < Math.max(c.taper, SETTLE) && cur[on] && !cur[on][at] && !(c.opens && lv(cur[on]) !== lv(h)); cur = cur[on]) {
        cur[on][at] = { ...c, from: d }
        // (and the block line beside the lane opening or closing in it, on as far as the lane goes)
        if (h.block?.taper && h.block.at === at && !cur[on].block) cur[on].block = { ...h.block }
        chain.push(cur[on])
        d += cur[on].sm.length
      }
      const last = chain[chain.length - 1]
      const room = d >= Math.max(c.taper, SETTLE) || last[trim] > 0 ? Infinity : d
      for (const p of chain) Object.assign(p[at], { room, reach: h.sm.length })
    }
  }
}

/**
 * A lane marked to merge (turn:lanes merge_to_left on the right, merge_to_right on the left) that a lane on the same
 * side takes up again a short way on (the next piece but one has it back, within the two tapers): on the ground it
 * is one lane all along, the joining traffic's lane carried on to where the next one opens (an auxiliary lane: an
 * on-ramp's lane running on to an exit). The carriageway keeps its width, the kerb straight, the lanes beside it where
 * they were; the line between them a block line the whole way. Not a kerb closing in and opening out again.
 */
function keepThrough(conts) {
  const next = new Map(), prev = new Map()
  for (const { a, b } of conts) { next.set(a, b); prev.set(b, a) }
  for (const [b, a] of prev) {
    const c = next.get(b)
    if (!c || !a.end?.drops || !b.start?.dropped || !c.start?.adds || a.end.drops !== c.start.adds || a.n !== c.n || b.end) continue
    const side = a.end.drops, extra = a.n - b.n
    const T = MAJOR.test(b.tags.highway) ? TAPER.fast : /^(primary|secondary)/.test(b.tags.highway) ? TAPER.city : TAPER.minor
    if (b.sm.length > 2 * T || Math.abs(a.w - b.w) > 0.01 || Math.abs(c.w - b.w) > 0.01) continue
    const merged = a.turns?.length === a.n && (side > 0 ? a.turns.slice(-extra).every((d) => d.includes('merge_to_left')) : a.turns.slice(0, extra).every((d) => d.includes('merge_to_right')))
    if (!merged) continue
    // The piece between: as wide as the two, its held edge where it was (away from the lane).
    const grow = a.width - b.width
    b.width = a.width
    b.mid += (side * grow) / 2
    a.end = null
    b.start = null
    c.start = null
    if (Math.abs(a.mid - b.mid) > 0.01) b.start = { left: a.mid - a.width / 2, width: a.width, anchor: -side }
    if (Math.abs(c.mid - b.mid) > 0.01) c.start = { left: b.mid - b.width / 2, width: b.width, anchor: -side }
    b.block = { kLeft: side > 0 ? b.n : extra, at: 'start', all: true }
    // The same line beside the lane on the piece before, the whole of it: the lane marked to merge is the joining
    // traffic's (see rules: a road with a lane for it all along has no block line of its own there).
    if (!a.block || a.block.kLeft === b.block.kLeft) a.block = { kLeft: b.block.kLeft, at: 'end', all: true }
  }
}

/**
 * The lanes a slip road's traffic joins on where the road has them after the join (see rules): the joining
 * traffic's own as far as they run on beside the others, up to where they close (the lanes ending, or marked to
 * merge) or leave again (with a slip road at a fork, or as turn lanes that way): an acceleration lane, or one
 * running on to an exit. All that way they are behind a block line. Lanes that just run on as the road's own (not
 * closing nor leaving within JOIN_MOST m) have none: they carry on. Runs after keepThrough (whose lanes it finds
 * already behind their block line) and before handOn.
 */
function joinedLanes(halves, conts) {
  const next = new Map(conts.map(({ a, b }) => [a, b]))
  for (const b of halves) {
    const j = b.joined
    if (!j) continue
    const away = j.side > 0 ? /^(right|slight_right|sharp_right|merge_to_left)$/ : /^(left|slight_left|sharp_left|merge_to_right)$/
    // Where the lanes go: they close at the piece's end, they leave at a fork there, or they are marked to turn off.
    const gone = (h) => h.end?.drops === j.side || (h.block?.at === 'end' && h.block.kLeft === j.kLeft)
    const turnsOff = (h) => {
      const own = h.turns?.length === h.n ? (j.side > 0 ? h.turns.slice(j.kLeft) : h.turns.slice(0, j.kLeft)) : []
      return own.length > 0 && own.every((dirs) => dirs.some((d) => away.test(d)))
    }
    const chain = []
    let last = -1
    for (let h = b, d = 0; h && h.n === b.n && !h.twoWay && d < JOIN_MOST && !chain.includes(h); d += h.sm.length, h = next.get(h)) {
      chain.push(h)
      if (gone(h) || turnsOff(h) || (h.block?.all && h.block.kLeft === j.kLeft)) last = chain.length - 1
      if (gone(h)) break
    }
    for (const h of chain.slice(0, last + 1)) if (!h.block || h.block.kLeft === j.kLeft) h.block = { kLeft: j.kLeft, at: 'start', all: true }
  }
}

/** Left edge and width at every sample, honouring what the ends must meet. */
function profile(h) {
  const { sm } = h
  const L = h.tags.highway && MAJOR.test(h.tags.highway) ? TAPER.fast : /^(primary|secondary)/.test(h.tags.highway) ? TAPER.city : TAPER.minor
  const total = sm.length
  const base = { left: h.mid - h.width / 2, width: h.width }
  // A change is done by 0.6 of the room it has (the width: the road from where it begins to the next node where
  // something must meet the road's own width) and 0.8 of its reach (the held edge); see handOn. At most 1 m of
  // width per 2 m of road, however wide the change.
  const taperOf = (c) => Math.min(Math.max(c.taper ?? L, 3 * Math.abs(c.width - base.width)), (c.room ?? total) * 0.6)
  const settleOf = (c) => Math.min(SETTLE, (c.reach ?? total) * 0.8)
  // A lane opening before a fork (see rules) with no room to open in: only as wide as opens at 1 m in 4 m there,
  // the rest of it a step where the slip road starts, as with none (not the road's width jumping).
  const endW = h.end?.opens ? Math.min(h.end.width, base.width + ((h.end.room ?? total) * 0.6) / 4) : h.end?.width
  // Too little of it to be a lane: no block line beside it (it would fall on the line between the road's own lanes).
  if (h.end?.opens && Math.round(endW / h.w) <= h.n) h.block = null
  const tS = h.start && taperOf(h.start), tE = h.end && taperOf({ ...h.end, width: endW })
  const settleS = h.start && settleOf(h.start), settleE = h.end && settleOf(h.end)
  const left = [], width = []
  for (let i = 0; i < sm.p.length; i++) {
    // how far from where each change begins (a change handed on from the piece before begins `from` metres before this one)
    const s = sm.s[i], sS = s + (h.start?.from ?? 0), sE = total - s + (h.end?.from ?? 0)
    let W = base.width, edgeS = null, edgeE = null
    if (h.start) W += (h.start.width - base.width) * (1 - smooth(sS / tS))
    if (h.end) W += (endW - base.width) * (1 - smooth(sE / tE))
    // The edge that is held: where the end says, settling back to the line's middle slowly.
    if (h.start) {
      const held = h.start.anchor < 0 ? h.start.left : h.start.left + h.start.width
      const own = h.start.anchor < 0 ? base.left : base.left + base.width
      edgeS = { anchor: h.start.anchor, at: own + (held - own) * (1 - Math.max(smooth(sS / settleS), (!h.start.from && h.start.frac?.[i]) || 0)) }
    }
    if (h.end) {
      const held = h.end.anchor < 0 ? h.end.left : h.end.left + h.end.width
      const own = h.end.anchor < 0 ? base.left : base.left + base.width
      edgeE = { anchor: h.end.anchor, at: own + (held - own) * (1 - Math.max(smooth(sE / settleE), (!h.end.from && h.end.frac?.[i]) || 0)) }
    }
    const fromEdge = (e) => (e.anchor < 0 ? e.at : e.at - W)
    let l
    if (edgeS && edgeE) l = lerp(fromEdge(edgeS), fromEdge(edgeE), smooth(sS / (sS + sE)))
    else if (edgeS) l = fromEdge(edgeS)
    else if (edgeE) l = fromEdge(edgeE)
    else l = base.left
    left.push(l)
    width.push(W)
  }
  h.left = left
  h.W = width
  // The edge the lane lines are measured from: where a lane closes (or opens, before a fork) at the end, the edge
  // held there (so the line beside that lane stays on the asphalt to the end); else the one held at the start.
  h.anchorSide = (h.end && Math.abs(h.end.width - h.width) > 0.1 ? h.end.anchor : null) ?? h.start?.anchor ?? h.end?.anchor ?? -1
}

/**
 * A slip road held on its road's kerb (see heldFrac) is never on the road's side of where that kerb really is,
 * once both are laid out: the kerb goes where the road's own ends and lane changes put it (moved off its line,
 * curving away), not along the line it had at the node, and the slip road's edge is freed by its own line's
 * way out and by its two ends' blending. Where the two run side by side from the node, the slip road is moved
 * out to the kerb: side by side, touching, neither on the other's lanes. At the node it stays where the piece
 * before (or after) meets it (any odds with the kerb there easing off over the first 30 m); the move comes and
 * goes by at most EASE m per m (as an edge does to an island, see fitToAreas) and is gone at the piece's far
 * end, where the next piece meets it: the kerb bends, it does not step. Not on a short piece inside a junction.
 */
/**
 * A way's turn lanes say where its lanes go at its end. A piece of it that ends where the road only goes on
 * (no junction: a slip road joining, a node shared with a path) paints what the way's next piece does, so the
 * arrows before a slip road parting are exit arrows all along the way, not only on its last piece.
 */
function exitsAlongWays(halves) {
  // The way's piece that starts where this one ends, going the same way (its id is the way's, then ':').
  const key = (h, node) => `${h.seg.id.split(':')[0]}|${h.dir}|${node}`
  const same = new Map(), outOf = new Map(), ins = new Map()
  for (const h of halves) {
    if (h.nodes.length > 1) ins.set(h.to, (ins.get(h.to) ?? 0) + 1)
    if (!h.turns) continue
    same.set(key(h, h.from), h)
    if (!outOf.has(h.from)) outOf.set(h.from, [])
    outOf.get(h.from).push(h)
  }
  // Else the road goes on in another way (OSM splits a road wherever its tags change): the piece of it that
  // starts there with the same turn lanes (or as many lanes), the least turned from this one and no more
  // than a road bends, whatever its way.
  // A slip road joining a road (two coming in there) whose outer lanes, on one side, turn as its own do goes on
  // as those lanes.
  const joinsAs = (a, b) => b.n > a.n && ins.get(a.to) === 2 && b.turns?.length === b.n && [b.turns.slice(0, a.n), b.turns.slice(-a.n)].some((t) => JSON.stringify(t) === JSON.stringify(a.turns))
  const lanesAlike = (a, b) => a.n === b.n || JSON.stringify(a.turns) === JSON.stringify(b.turns) || joinsAs(a, b)
  const next = (q) =>
    same.get(key(q, q.to)) ??
    (outOf.get(q.to) ?? [])
      .filter((b) => b.seg !== q.seg && b.nodes.length > 1 && b.twoWay === q.twoWay && lanesAlike(q, b) && Math.abs(turn(q.hEnd, b.hStart)) < (35 * Math.PI) / 180)
      .sort((a, b) => Math.abs(turn(q.hEnd, a.hStart)) - Math.abs(turn(q.hEnd, b.hStart)))[0]
  for (const h of halves) {
    if (!h.turns || h.exits) continue
    let q = h
    // (a closed way would go round for ever: a road has not that many pieces)
    for (let k = 0; q && !q.exits && q.trim1 === 0 && k < 50; k++) q = next(q)
    if (q?.exits) h.exits = q.exits
  }
}

function holdToKerb(gores) {
  for (const { kind, main, slip } of gores) {
    const at = kind === 'diverge' ? 'start' : 'end', c = slip[at], total = slip.sm.length
    if (!c?.frac || c.from || total < 30 || !main.left || !slip.left) continue
    const edge = c.anchor < 0 ? c.left : c.left + c.width
    const own = c.anchor < 0 ? slip.mid - slip.width / 2 : slip.mid + slip.width / 2
    const need = Math.abs(edge - own)
    // The road's kerb on the slip road's side.
    const kerb = main.sm.p.map((_, j) => right(main.sm, j, c.anchor < 0 ? main.left[j] + main.W[j] : main.left[j]))
    const n = slip.sm.p.length, push = new Array(n).fill(0)
    const near = (i) => (at === 'start' ? slip.sm.s[i] : total - slip.sm.s[i])
    let odds = null
    for (let k = 0; k < n; k++) {
      const i = at === 'start' ? k : n - 1 - k
      // Where the slip road's cross-section here meets the kerb (the nearest crossing), right positive, where
      // the kerb runs along it there; none past the road's end, or far off, or across it (a tight turn).
      const p = slip.sm.p[i], [nx, ny] = [slip.sm.t[i][1], -slip.sm.t[i][0]]
      let off = null, along = 0
      for (let j = 1; j < kerb.length; j++) {
        const a = kerb[j - 1], ex = kerb[j][0] - a[0], ey = kerb[j][1] - a[1], den = nx * ey - ny * ex
        if (Math.abs(den) < 1e-9) continue
        const u = ((a[0] - p[0]) * ey - (a[1] - p[1]) * ex) / den, v = ((a[0] - p[0]) * ny - (a[1] - p[1]) * nx) / den
        if (v >= 0 && v <= 1 && (off == null || Math.abs(u) < Math.abs(off))) {
          off = u
          along = Math.abs(den) / (Math.hypot(ex, ey) || 1)
        }
      }
      // Only while the two run side by side from the node: once they part (or the kerb is lost), no more.
      if (off == null || along < 0.95 || Math.abs(off - edge) > need + 2) {
        if (near(i) < 6) continue
        break
      }
      // How far the kerb is from the held edge at the node (the first crossing, within 6 m of it).
      if (odds == null) odds = near(i) < 6 ? off - edge : 0
      off -= odds * (1 - smooth(near(i) / Math.min(30, total / 2)))
      push[i] = Math.max(0, c.anchor < 0 ? off - slip.left[i] : slip.left[i] + slip.W[i] - off)
    }
    for (let i = 1; i < n; i++) push[i] = Math.max(push[i], push[i - 1] - EASE * (slip.sm.s[i] - slip.sm.s[i - 1]))
    for (let i = n - 2; i >= 0; i--) push[i] = Math.max(push[i], push[i + 1] - EASE * (slip.sm.s[i + 1] - slip.sm.s[i]))
    const F = Math.min(20, total / 3)
    for (let i = 0; i < n; i++) {
      const by = Math.min(push[i], EASE * near(i)) * smooth((total - near(i)) / F)
      slip.left[i] += c.anchor < 0 ? by : -by
    }
  }
}

/**
 * Two carriageways never share ground. Where OSM draws two roads side by side closer than their lanes need (a
 * slip road's line inside its road's a little before it joins, the two carriageways of a dual road with too
 * little between their lines for their lanes), they are taken apart till they touch: a slip road, a link or the
 * lesser road the whole way, two alike by width (the narrower the more). Only where the two run side by side,
 * not where they cross; of two pieces meeting at a node, only a slip road and its road (the rules there place
 * the rest). First its lanes are taken narrower, down to NARROWEST m (their widths are a guess where OSM gives
 * none), the kerb on the other side staying where it was: two carriageways a little too close keep their outer
 * kerbs and meet between them, with no bulge (not a slip road, nor a piece in a taper: see below). Only the rest
 * is a move sideways, which comes and goes by at most
 * APART m per m, goes on through the next piece of the same road, and is gone where the road's run of pieces
 * ends (there by EASE: at a fork or a join, say), so no kerb steps; into a junction it may go on to the end (the
 * junction is paved to whatever edges meet it).
 */
function keepApart(halves, gores, conts) {
  const ROAD = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)(_link)?$/
  const RANK = ['residential', 'unclassified', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway']
  const link = (h) => /_link$/.test(h.tags.highway)
  const rank = (h) => RANK.indexOf(h.tags.highway.replace(/_link$/, '')) - (link(h) ? 0.5 : 0)
  // How much of the move this one makes: a slip road beside the road it leaves or joins, all of it.
  const share = (h, o) => {
    for (const g of gores) {
      if (g.slip === h && (g.main === o || g.from === o || g.to === o)) return 1
      if (g.slip === o && (g.main === h || g.from === h || g.to === h)) return 0
    }
    // Two alike: the narrower the more (a one-lane road beside a five-lane one moves, the wide one hardly).
    return rank(h) < rank(o) ? 1 : rank(h) > rank(o) ? 0 : o.width / (h.width + o.width)
  }
  const lvOf = new Map(halves.map((h) => [h, `${h.tags.bridge ?? 'no'}|${h.tags.tunnel ?? 'no'}|${h.tags.layer ?? 0}`]))
  const lv = (h) => lvOf.get(h)
  // A slip road and the road it leaves or joins meet at a node, but run side by side from it: those are kept apart too.
  const beside = new Map()
  for (const { main, slip } of gores) for (const [x, y] of [[main, slip], [slip, main]]) beside.set(x, (beside.get(x) ?? new Set()).add(y))
  // Two slip roads (parting from the road a little apart, say) are left as their forks lay them: one moved off the
  // other leaves the ground by the fork of the other unpaved.
  const slips = new Set(gores.map((g) => g.slip))
  // The pieces a road goes on from and into: the same road, never in its way.
  const onFrom = new Map()
  for (const { a, b } of conts) for (const [x, y] of [[a, b], [b, a]]) onFrom.set(x, (onFrom.get(x) ?? new Set()).add(y))
  const all = halves.filter((h) => h.left && ROAD.test(h.tags.highway ?? ''))
  // Every carriageway's two kerbs (where it is not in a junction), by grid cell.
  const G = 6, cells = new Map(), cellOf = (gx, gy) => (gx + 32768) * 65536 + gy + 32768
  for (const o of all) {
    const i0 = idxAt(o.sm, o.trim0), i1 = idxAt(o.sm, o.sm.length - o.trim1)
    for (const k of [0, 1]) {
      const pts = polyline(o.sm, i0, i1, (i) => o.left[i] + k * o.W[i])
      for (let j = 1; j < pts.length; j++) {
        const a = pts[j - 1], b = pts[j]
        for (let gx = Math.floor(Math.min(a[0], b[0]) / G); gx <= Math.floor(Math.max(a[0], b[0]) / G); gx++) {
          for (let gy = Math.floor(Math.min(a[1], b[1]) / G); gy <= Math.floor(Math.max(a[1], b[1]) / G); gy++) {
            const key = cellOf(gx, gy)
            if (!cells.has(key)) cells.set(key, [])
            cells.get(key).push({ o, k, a, b })
          }
        }
      }
    }
  }
  // the move each piece wants at each sample (right positive), and the clear ground on each side of it
  const moves = new Map(), rooms = new Map()
  for (const h of all) {
    if (h.twoWay) continue
    const n = h.sm.p.length, move = new Array(n).fill(0)
    const roomR = new Array(n).fill(Infinity), roomL = new Array(n).fill(Infinity)
    rooms.set(h, [roomR, roomL])
    const i0 = idxAt(h.sm, h.trim0), i1 = idxAt(h.sm, h.sm.length - h.trim1)
    const ends = new Set([h.from, h.to]), lvh = lv(h), goesOn = onFrom.get(h)
    let any = false
    for (let i = i0; i <= i1; i++) {
      const p = h.sm.p[i], [nx, ny] = [h.sm.t[i][1], -h.sm.t[i][0]]
      const Lh = h.left[i], Rh = Lh + h.W[i], reach = h.W[i] + 15
      // Where the cross-section here meets each other carriageway's kerbs (right of the line positive).
      const at = new Map(), seen = new Set()
      // The cells it passes through: a step of G / 2 at a time, and where a step goes to a cell that touches the last
      // one only at a corner, the cell it crosses between them (a kerb clipping that corner would be missed there, and
      // the lanes beside it narrowed in a notch).
      const keys = []
      for (let u = Lh - reach, gx0 = null, gy0 = null; u <= Rh + reach; u += G / 2) {
        const x = p[0] + nx * u, y = p[1] + ny * u, gx = Math.floor(x / G), gy = Math.floor(y / G)
        if (gx0 != null && gx !== gx0 && gy !== gy0) {
          // which grid line the step crosses first, the one between columns or the one between rows
          const tx = (Math.max(gx, gx0) * G - (x - nx * (G / 2))) / (nx * (G / 2)), ty = (Math.max(gy, gy0) * G - (y - ny * (G / 2))) / (ny * (G / 2))
          keys.push(tx < ty ? cellOf(gx, gy0) : cellOf(gx0, gy))
        }
        keys.push(cellOf(gx, gy))
        gx0 = gx
        gy0 = gy
      }
      for (const key of keys) {
        if (seen.has(key)) continue
        seen.add(key)
        for (const { o, k, a, b } of cells.get(key) ?? []) {
          if (o.seg === h.seg || lv(o) !== lvh || goesOn?.has(o)) continue
          const ex = b[0] - a[0], ey = b[1] - a[1], den = nx * ey - ny * ex
          // only a kerb running along this one (as holdToKerb has it)
          if (Math.abs(den) / (Math.hypot(ex, ey) || 1) < 0.95) continue
          const off = ((a[0] - p[0]) * ey - (a[1] - p[1]) * ex) / den, v = ((a[0] - p[0]) * ny - (a[1] - p[1]) * nx) / den
          if (v < 0 || v > 1 || Math.abs(off) > Math.abs(Lh) + reach) continue
          if (!at.has(o)) at.set(o, [null, null])
          const e = at.get(o)
          if (e[k] == null || Math.abs(off) < Math.abs(e[k])) e[k] = off
        }
      }
      let toRight = 0, toLeft = 0
      for (const [o, [u0, u1]] of at) {
        if (u0 == null || u1 == null) continue
        const lo = Math.min(u0, u1), hi = Math.max(u0, u1), mid = (lo + hi) / 2, own = (Lh + Rh) / 2
        // Lines drawn one on the other: which way is anyone's guess.
        if (Math.abs(mid - own) < 0.5) continue
        // Never moved onto a third one: only as far as the ground beside it is clear.
        if (mid > own) roomR[i] = Math.min(roomR[i], Math.max(0, lo - Rh))
        else roomL[i] = Math.min(roomL[i], Math.max(0, Lh - hi))
        // (one met at a node, or two slip roads: in the way, but neither moved for it)
        const s = ((ends.has(o.from) || ends.has(o.to)) && !beside.get(h)?.has(o)) || (slips.has(h) && slips.has(o)) ? 0 : share(h, o)
        if (!s) continue
        if (mid < own && hi > Lh) toRight = Math.max(toRight, Math.min(hi - Lh, h.W[i]) * s)
        if (mid > own && lo < Rh) toLeft = Math.max(toLeft, Math.min(Rh - lo, h.W[i]) * s)
      }
      // Squeezed from both sides: left where it is.
      if (toRight && toLeft) continue
      move[i] = toRight - toLeft
      if (move[i]) any = true
    }
    if (any) moves.set(h, move)
  }
  if (!moves.size) return
  // The road's runs of pieces (each going on into the next), so a move goes on through a seam. Not past a slip
  // road leaving or joining: there the road, the slip road and the piece before or after meet where they are.
  const next = new Map(), prev = new Map()
  for (const { a, b } of conts) {
    if (a.twoWay || b.twoWay || !a.left || !b.left || next.has(a) || prev.has(b)) continue
    next.set(a, b)
    prev.set(b, a)
  }
  const done = new Set()
  for (const h of moves.keys()) {
    if (done.has(h)) continue
    let first = h
    for (const seen = new Set([h]); prev.has(first) && !seen.has(prev.get(first)); ) seen.add((first = prev.get(first)))
    const run = []
    for (let cur = first; cur && !done.has(cur); cur = next.get(cur)) {
      done.add(cur)
      run.push(cur)
    }
    // Along the run: how far from its start, and the move wanted, each sample, and how much narrower its lanes may
    // be taken there. A slip road's are not (its kerbs are its gore's, at the node it parts or joins at): it moves.
    // Nor where a piece is still opening or closing (narrower or wider than its lanes, in a taper): the rules
    // there lay it, and it is left as they do.
    const S = [], M = [], where = [], room = [[], []], spare = []
    let base = 0
    for (const p of run) {
      const m = moves.get(p), r = rooms.get(p)
      for (let i = 0; i < p.sm.p.length; i++) {
        const taper = Math.abs(p.W[i] - p.width) > 0.01
        S.push(base + p.sm.s[i])
        M.push(m && (slips.has(p) || !taper) ? m[i] : 0)
        where.push([p, i])
        for (const k of [0, 1]) room[k].push(r ? r[k][i] : Infinity)
        spare.push(slips.has(p) || taper ? 0 : Math.max(0, p.W[i] - p.n * NARROWEST - (p.known ? GUTTERS : 0)))
      }
      base += p.sm.length
    }
    const N = S.length, total = S[N - 1]
    // Gone by the run's ends as fast as an edge to an island (EASE), so a fork or a join still meets where the
    // rules put it; not at an end in a junction (paved to whatever edges meet it).
    const free0 = run[0].trim0 > 0, free1 = run[run.length - 1].trim1 > 0
    // Eased along the run, by at most `g` m per m: the most wanted near by spread out to either side (`up`), or the
    // least (never more than wanted anywhere).
    const eased = (x, g, up = true) => {
      const f = up ? Math.max : Math.min, k = up ? -g : g
      for (let i = 1; i < N; i++) x[i] = f(x[i], x[i - 1] + k * (S[i] - S[i - 1]))
      for (let i = N - 2; i >= 0; i--) x[i] = f(x[i], x[i + 1] + k * (S[i + 1] - S[i]))
      return x
    }
    for (const sign of [1, -1]) {
      // How much is taken by narrowing its lanes (see below), eased but never more than wanted (more would open
      // ground between the two; less leaves them sharing a little) and gone by the run's ends at the same rate, and
      // how much by a move (as far as the ground beside is clear), eased.
      const want = M.map((x) => Math.max(0, sign * x))
      const vn = eased(want.map((x, i) => Math.min(x, spare[i], free0 ? Infinity : APART * S[i], free1 ? Infinity : APART * (total - S[i]))), APART, false)
      const vs = eased(want.map((x, i) => Math.min(Math.max(0, x - spare[i]), room[sign > 0 ? 0 : 1][i])), APART)
      // the clear ground that way, eased the same (where it narrows the move gives way before it, not at it)
      const c = room[sign > 0 ? 0 : 1].slice()
      for (let i = 1; i < N; i++) c[i] = Math.min(c[i], c[i - 1] + APART * (S[i] - S[i - 1]))
      for (let i = N - 2; i >= 0; i--) c[i] = Math.min(c[i], c[i + 1] + APART * (S[i + 1] - S[i]))
      for (let i = 0; i < N; i++) {
        const by = Math.min(vn[i] + vs[i], free0 ? Infinity : EASE * S[i], free1 ? Infinity : EASE * (total - S[i]))
        if (!(by > 0)) continue
        // Its lanes narrower first (their widths are a guess where OSM gives none), down to NARROWEST m a lane, the
        // kerb away from the other where it was; only the rest a move, as far as the ground beyond is clear.
        const [p, j] = where[i], narrow = Math.min(by, vn[i]), shift = Math.min(by - narrow, vs[i], c[i])
        if (sign > 0) p.left[j] += narrow + shift
        else p.left[j] -= shift
        p.W[j] -= narrow
        if (narrow) (p.narrowed ??= new Array(p.W.length).fill(0))[j] += narrow
      }
    }
  }
}

// ---- output ----------------------------------------------------------------------------------------

function polyline(sm, i0, i1, off) {
  const pts = []
  for (let i = i0; i <= i1; i++) pts.push(right(sm, i, typeof off === 'function' ? off(i) : off))
  return pts
}
/**
 * A kerb with the loop taken out where it folds back over itself. On the inside of a bend sharper than the road
 * is wide (a hairpin round a car wash or a filling station), the kerb's points either side of the bend run past
 * each other: the outline crosses itself, a lobe of road on the land and a spike of land on the road. The kerb
 * is cut where it crosses, as one is built: a corner there. Only a short loop, at most `most` m round; a longer
 * one is the road itself going round and crossing (a bridge over its own approach), left as it is.
 */
function unfold(pts, most) {
  const out = pts.slice()
  for (let i = 0; i + 3 < out.length; i++) {
    let cut = null
    for (let j = i + 2, run = 0; j + 1 < out.length; j++) {
      run += len(sub(out[j], out[j - 1]))
      if (run > most) break
      const a = out[i], b = out[i + 1], c = out[j], d = out[j + 1]
      const r = sub(b, a), s = sub(d, c), den = r[0] * s[1] - r[1] * s[0]
      if (Math.abs(den) < 1e-12) continue
      const q = sub(c, a), t = (q[0] * s[1] - q[1] * s[0]) / den, u = (q[0] * r[1] - q[1] * r[0]) / den
      // The farthest crossing within reach: a loop inside the loop goes with it.
      if (t > 0 && t < 1 && u > 0 && u < 1) cut = { j, p: [a[0] + r[0] * t, a[1] + r[1] * t] }
    }
    if (cut) out.splice(i + 1, cut.j - i, cut.p)
  }
  return out
}
/**
 * A kerb `off(i)` m right of a sampled line, from sample i0 to i1, as it is built round a sharp bend. Each point is
 * set out square to the line's tangent there, smoothed over its neighbours (see sample); on the inside of a bend
 * sharper than that smoothing, the points by the bend come out nearer the line than the kerb is (a spike of land
 * poking into the road toward the bend's corner). Those are left out: the kerb goes on along each side of the bend
 * to the corner where the two meet, as built (not cut across it, paving the ground beyond), and is unfolded where
 * its two sides still cross (see unfold). Its two ends stay (the
 * corners a junction's paving meets), and so do the points where its cross-sections are turned to the road it
 * parts from or joins (see alignTo): set out square to that road, they are nearer its own line on purpose.
 */
function kerb(h, i0, i1, off, most) {
  const { sm } = h, pts = [], ix = [], gap = []
  const turned = (i) => (h.turned?.start != null && sm.s[i] <= h.turned.start) || (h.turned?.end != null && sm.length - sm.s[i] <= h.turned.end)
  for (let i = i0; i <= i1; i++) {
    const o = Math.abs(off(i)), p = right(sm, i, off(i))
    let ka = i, kb = i
    while (ka > 0 && sm.s[i] - sm.s[ka] < o + 4) ka--
    while (kb + 1 < sm.p.length && sm.s[kb] - sm.s[i] < o + 4) kb++
    // Only on the inside of the bend (the way the line turns there): outside, the kerb goes round it as it is.
    const inside = off(i) * (sm.t[ka][0] * sm.t[kb][1] - sm.t[ka][1] * sm.t[kb][0]) < 0
    // How near the line it comes, within o + 4 m along it either way.
    const near = () => {
      let d = Infinity
      for (let k = ka; k < kb; k++) d = Math.min(d, toSeg(p, sm.p[k], sm.p[k + 1]))
      return d
    }
    if (i === i0 || i === i1 || turned(i) || !inside || near() > o - Math.max(0.25, 0.15 * o)) {
      pts.push(p)
      ix.push(i)
    } else gap[pts.length] = Math.max(gap[pts.length] ?? 0, o)
  }
  // Where points were left out: the corner where the kerb on either side, carried on straight, meets (if it is ahead
  // of the one side and behind the other, and near: else the two kept points are joined straight). At an end (a cut
  // corner) the kerb's way on is the line's own there.
  const out = []
  for (let k = 0; k < pts.length; k++) {
    if (gap[k] != null && k >= 1) {
      const b = pts[k - 1], c = pts[k]
      const r = k >= 2 ? sub(b, pts[k - 2]) : sm.t[ix[k - 1]], q = k + 1 < pts.length ? sub(pts[k + 1], c) : sm.t[ix[k]]
      const den = r[0] * q[1] - r[1] * q[0]
      if (Math.abs(den) > 1e-9) {
        const w = sub(c, b), t = (w[0] * q[1] - w[1] * q[0]) / den, u = (w[0] * r[1] - w[1] * r[0]) / den
        const x = [b[0] + r[0] * t, b[1] + r[1] * t]
        if (t > 0 && u < 0 && len(sub(x, b)) < 2 * gap[k] + 2 && len(sub(x, c)) < 2 * gap[k] + 2) out.push(x)
      }
    }
    out.push(pts[k])
  }
  return unfold(out, most)
}
/** The distance from p to the segment a-b. */
function toSeg(p, a, b) {
  const d = sub(b, a), L = d[0] * d[0] + d[1] * d[1]
  const t = L > 1e-12 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / L)) : 0
  return len(sub(p, [a[0] + d[0] * t, a[1] + d[1] * t]))
}
const idxAt = (sm, s) => {
  let i = 0
  while (i < sm.s.length - 1 && sm.s[i] < s) i++
  return i
}

/**
 * Moves a line (points in metres, every STEP) onto the white line painted nearest it on the photo: across
 * the line at each point, the middle of the narrowest run of paint (0.08-0.6 m wide, a painted line, not a
 * chevron's foot or a concrete lane) within 2.5 m, on the line's own side of the island; where such a line
 * was found at 3 or more of the 9 points round, the median of those; between such stretches the shift goes
 * over in a straight line, and holds past the last; then averaged over 5 points.
 * paint(lon, lat) -> true where the photo shows paint.
 */
/** How far across an island edge its painted line is looked for, either side, metres. */
const REACH = 3.5, INWARD = 3.5
function snapToPaint(pts, paint, P, other) {
  const n = pts.length
  const found = new Array(n).fill(null)
  const normals = pts.map((_, k) => {
    const a = pts[Math.max(0, k - 1)], b = pts[Math.min(n - 1, k + 1)], d = sub(b, a), l = len(d) || 1
    return [-d[1] / l, d[0] / l]
  })
  // Which side the island (the other edge) is on: this edge's line is looked for on its own side of it.
  let vote = 0
  for (let k = 0; k < n; k++) {
    if (!other[k]) continue
    const d = (other[k][0] - pts[k][0]) * normals[k][0] + (other[k][1] - pts[k][1]) * normals[k][1]
    if (Math.abs(d) > 0.3) vote += Math.sign(d)
  }
  const inward = Math.sign(vote) || 1
  for (let k = 0; k < n; k++) {
    const [nx, ny] = normals[k]
    let best = null
    let run = null
    for (let t = -REACH; t <= REACH + 0.01; t += 0.05) {
      const on = paint(...P.from([pts[k][0] + nx * t, pts[k][1] + ny * t]))
      if (on && run == null) run = t
      if ((!on || t > REACH) && run != null) {
        const w = t - run, c = (t + run) / 2
        if (w >= 0.08 && w <= 0.6 && c * inward <= INWARD && (best == null || Math.abs(c) < Math.abs(best))) best = c
        run = null
      }
    }
    found[k] = best == null ? null : { t: best }
  }
  const shift = found.map((f, k) => {
    const near = []
    for (let j = Math.max(0, k - 4); j <= Math.min(n - 1, k + 4); j++) if (found[j]) near.push(found[j].t)
    if (near.length < 3) return null
    near.sort((x, y) => x - y)
    return near[near.length >> 1]
  })
  const known = shift.map((v, k) => (v == null ? -1 : k)).filter((k) => k >= 0)
  if (!known.length) return
  for (let k = 0; k < n; k++) {
    if (shift[k] != null) continue
    const after = known.find((j) => j > k), before = known.findLast((j) => j < k)
    shift[k] = before == null ? shift[after] : after == null ? shift[before] : shift[before] + ((shift[after] - shift[before]) * (k - before)) / (after - before)
  }
  const even = shift.map((v, k) => {
    let sum = 0, c = 0
    for (let j = Math.max(0, k - 2); j <= Math.min(n - 1, k + 2); j++) if (shift[j] != null) { sum += shift[j]; c++ }
    return v == null || !c ? v : sum / c
  })
  for (let k = 0; k < n; k++) if (even[k] != null) pts[k] = [pts[k][0] + normals[k][0] * even[k], pts[k][1] + normals[k][1] * even[k]]
}

/**
 * Where the photo shows a road's lane lines, the road is put on them: along it, 30 m at a time, the paint
 * across it (0.1 m bins, some 4 m past each kerb) is summed into one profile - dashes add up into clear
 * peaks, specks do not - and the shift of the whole road and the width of its lanes that put its lines on
 * the most paint are found (shift within 2.5 m, lane 2.6-4.4 m). A one-way road is moved stretch by stretch
 * (the shifts in between drawn straight), its lanes given the width most stretches agree on; a two-way road
 * is moved and widened as one, both halves about the line between them. Where the profile shows no clear
 * lines (no better than three times what the lines would catch anywhere), the road stays as it was.
 * Measured only: returns what it found for each road, by fitKey, for applyFits to put on (now, or later
 * from the fits scripts/roads/photo-fit.ts keeps, so a tile need not read the photo to be drawn).
 */
function measureFits(halves, paint, P) {
  const BIN = 0.1, WIN = 15
  const profile = (h, i0, i1, from, to) => {
    const n = Math.round((to - from) / BIN), out = new Float64Array(n)
    for (let i = i0; i <= i1; i++) for (let b = 0; b < n; b++) if (paint(...P.from(right(h.sm, i, h.left[i] + from + b * BIN)))) out[b]++
    // smoothed over 3 bins (a line is 0.1-0.3 m wide)
    return out.map((v, b) => (out[Math.max(0, b - 1)] + v + out[Math.min(n - 1, b + 1)]) / 3)
  }
  // Best (shift, lane width) for lines at these lane positions (k * width, from the profile's zero), weighted.
  // With lines a lane apart, a shift by a whole lane puts nearly all of them on paint again: such a road is
  // only moved within half a lane, the nearest of those, as OSM's line is seldom a lane out. A lone line may
  // go the whole 2.5 m.
  const fit = (prof, from, ks, w0) => {
    const at = (o) => { const b = Math.round((o - from) / BIN); return b >= 0 && b < prof.length ? prof[b] : 0 }
    let best = null, total = 0, count = 0
    for (let w = Math.max(2.6, w0 - 0.9); w <= Math.min(4.4, w0 + 0.6); w += 0.05) {
      const reach = ks.length > 1 ? Math.min(2.5, w / 2) : 2.5
      for (let d = -reach; d <= reach + 1e-9; d += 0.1) {
        let s = 0
        for (const [k, wt] of ks) s += wt * at(d + k * w)
        total += s
        count++
        if (!best || s > best.s) best = { s, d, w }
      }
    }
    return best && best.s > 2.2 * (total / count) && best.s > 0 ? best : null
  }
  // Streets OSM gives no lanes for, drawn plain: where the photo shows a line down the middle, it is drawn,
  // the street put on it (not yards and service roads, whose paint is parking bays and the like).
  const PLAIN_LINED = /^(primary|secondary|tertiary|unclassified|residential)(_link)?$/
  const median = (v) => { const s = [...v].sort((a, b) => a - b); return s[s.length >> 1] }
  // how far the stretches' own shifts lie from the one taken (their median distance): how sure the fit is
  const spread = (ds, at) => median(ds.map((d, i) => Math.abs(d - at(i))))
  const done = new Set()
  const fits = {}
  const r2 = (v) => Math.round(v * 100) / 100
  const meanLeft = (h) => h.left.reduce((a, b) => a + b, 0) / h.left.length
  const dbg = process.env.FIT_DEBUG ? (h, msg) => console.error(`fit ${h.seg.id} ${h.tags.highway} n=${h.n} len=${Math.round(h.sm.length)} ${msg}`) : () => {}
  for (const h of halves) {
    let seen = 0
    if (!h.left || done.has(h)) continue
    if (!h.known && h.twoWay && h.dir === 1 && h.sm.length >= 30 && PLAIN_LINED.test(h.tags.highway ?? '')) {
      const b = halves.find((o) => o.seg === h.seg && o.dir === -1)
      if (!b) continue
      done.add(h).add(b)
      const ds = []
      for (let s0 = 0; s0 < h.sm.length; s0 += WIN) {
        const i0 = idxAt(h.sm, s0), i1 = idxAt(h.sm, Math.min(h.sm.length, s0 + 2 * WIN))
        if (paint.covers && !paint.covers(...P.from(h.sm.p[idxAt(h.sm, s0 + WIN)]))) continue
        seen++
        const r = fit(profile(h, i0, i1, -4, 4), -4, [[0, 1]], h.w)
        if (r) ds.push(r.d)
      }
      if (ds.length < Math.max(1, Math.round(seen / 3))) { dbg(h, `plain: no middle line (${ds.length})`); continue }
      const d = median(ds)
      dbg(h, `plain: middle line, d=${d.toFixed(2)}`)
      fits[fitKey(h, 'f')] = { k: 'plain', d: r2(d), l0: r2(meanLeft(h)), n: ds.length, of: seen, m: r2(spread(ds, () => d)) }
      continue
    }
    if (!h.known || h.sm.length < 20) { if (h.dir === 1 || !h.twoWay) dbg(h, h.known ? 'short' : 'no lanes in OSM'); continue }
    if (h.twoWay) {
      // Both halves as one: lines at the middle and every lane either side, in the forward half's frame.
      const f = h.dir === 1 ? h : halves.find((o) => o.seg === h.seg && o.dir === 1)
      const b = halves.find((o) => o.seg === h.seg && o.dir === -1)
      if (!f || !b) continue
      done.add(f).add(b)
      const ks = [[0, 1]]
      for (let k = 1; k <= f.n; k++) ks.push([k, k === f.n ? 0.5 : 1])
      for (let k = 1; k <= b.n; k++) ks.push([-k, k === b.n ? 0.5 : 1])
      const from = -(b.n * b.w + 4), to = f.n * f.w + 4
      const ds = [], ws = []
      for (let s0 = 0; s0 < f.sm.length; s0 += WIN) {
        const i0 = idxAt(f.sm, s0), i1 = idxAt(f.sm, Math.min(f.sm.length, s0 + 2 * WIN))
        if (paint.covers && !paint.covers(...P.from(f.sm.p[idxAt(f.sm, s0 + WIN)]))) continue
        seen++
        // relative to the line between the halves (the forward half's left edge)
        const prof = profile(f, i0, i1, from, to)
        const r = fit(prof, from, ks, f.w)
        if (r) { ds.push(r.d); ws.push(r.w) }
      }
      if (ds.length < Math.max(1, Math.round(seen / 3))) { dbg(f, `two-way: ${ds.length} stretches fit, too few`); continue }
      dbg(f, `two-way: ${ds.length} fit, d=${median(ds).toFixed(2)} w=${median(ws).toFixed(2)}`)
      fits[fitKey(f, 'f')] = { k: 'two', d: r2(median(ds)), w: r2(median(ws)), l0: r2(meanLeft(f)), n: ds.length, of: seen, m: r2(spread(ds, () => median(ds))) }
      continue
    }
    done.add(h)
    const ks = []
    for (let k = 0; k <= h.n; k++) ks.push([k, k === 0 || k === h.n ? 0.5 : 1])
    const at = []
    for (let s0 = 0; s0 < h.sm.length; s0 += WIN) {
      const i0 = idxAt(h.sm, s0), i1 = idxAt(h.sm, Math.min(h.sm.length, s0 + 2 * WIN))
      if (paint.covers && !paint.covers(...P.from(h.sm.p[idxAt(h.sm, s0 + WIN)]))) continue
      seen++
      const prof = profile(h, i0, i1, -4, h.n * h.w + 4)
      const r = fit(prof, -4, ks, h.w)
      if (r) at.push({ s: Math.min(h.sm.length, s0 + WIN), d: r.d, w: r.w })
    }
    if (at.length < Math.max(1, Math.round(seen / 3))) { dbg(h, `one-way: ${at.length} stretches fit, too few`); continue }
    dbg(h, `one-way: ${at.length} fit, d=${median(at.map((a) => a.d)).toFixed(2)} w=${median(at.map((a) => a.w)).toFixed(2)}`)
    const w = median(at.map((a) => a.w))
    // One straight shift along it (a road is not wavy): fitted to the stretches, those 0.6 m off it left
    // out and fitted again; a short road (or too few stretches) just moved by their median.
    const line = (pts) => {
      const n = pts.length, sx = pts.reduce((v, p) => v + p.s, 0), sy = pts.reduce((v, p) => v + p.d, 0)
      const sxx = pts.reduce((v, p) => v + p.s * p.s, 0), sxy = pts.reduce((v, p) => v + p.s * p.d, 0)
      const den = n * sxx - sx * sx
      if (n < 3 || Math.abs(den) < 1e-6) return { a: median(pts.map((p) => p.d)), b: 0 }
      const b = (n * sxy - sx * sy) / den
      return { a: (sy - b * sx) / n, b }
    }
    let m = line(at)
    const kept = at.filter((p) => Math.abs(p.d - (m.a + m.b * p.s)) < 0.6)
    if (kept.length >= 2) m = line(kept)
    // the line's ends as they are (applyFits holds it within 2.5 m)
    fits[fitKey(h, 'o')] = { k: 'one', d0: r2(m.a), d1: r2(m.a + m.b * h.sm.length), w: r2(w), l0: r2(meanLeft(h)), n: at.length, of: seen, m: r2(spread(at.map((p) => p.d), (i) => m.a + m.b * at[i].s)) }
  }
  return fits
}

/**
 * A road piece's name in the fits: its way, its first and last node, and 'f' (a two-way road, both halves)
 * or 'o' (one way). Not its place in the way: that changes whenever the way is cut anew at another node.
 */
const fitKey = (h, k) => `${h.seg.id.slice(0, h.seg.id.indexOf(':'))}:${h.seg.nodes[0]}-${h.seg.nodes[h.seg.nodes.length - 1]}:${k}`

/** A change of lane width smaller than this is left: the paint does not tell it, and kerbs would wobble. */
const FIT_MIN_DW = 0.25
/** How far a road is eased from its own fit to where it meets the next piece, metres (at most half its length). */
const FIT_EASE = 40
/**
 * Whether a fit can be trusted: its stretches agree (within FIT_SPREAD of the shift taken, the median of
 * them), there are two or more, and a road with lines a lane apart is not at the edge of its search (half a
 * lane: the next lane's lines may have caught it as well). A width at the edge of its range is not taken.
 */
const FIT_SPREAD = 0.3
const trusted = (fit) => {
  if (!(fit.n >= 2 && fit.m <= FIT_SPREAD)) return false
  if (fit.k === 'plain') return Math.abs(fit.d) < 2.4
  const edge = Math.min(2.5, fit.w / 2) - 0.1
  return fit.k === 'two' ? Math.abs(fit.d) < edge : Math.abs(fit.d0) < 2.5 && Math.abs(fit.d1) < 2.5
}
const sureWidth = (w) => w > 2.65 && w < 4.35

/**
 * Puts measureFits' findings on the roads: each moved by its shift (less what the rules have moved it by
 * since it was measured: l0, its line's mean offset then) and its lanes given their width. Where a road
 * goes on into the next piece, both are eased over 40 m to the shift between theirs, so the kerbs meet;
 * where one parts or joins, eased to none, so the fork stays as the rules drew it.
 */
function applyFits(halves, fits, conts, gores) {
  const meanLeft = (h) => h.left.reduce((a, b) => a + b, 0) / h.left.length
  const pairOf = (h) => halves.find((o) => o.seg === h.seg && o.dir === -1 && o.left)
  // per half: the shift at each sample and the lane width change
  const got = new Map()
  for (const h of halves) {
    if (!h.left || got.has(h)) continue
    if (h.twoWay) {
      if (h.dir !== 1) continue
      const fit = fits[fitKey(h, 'f')], b = pairOf(h)
      if (!fit || !b || !trusted(fit) || !((fit.k === 'plain' && !h.known) || (fit.k === 'two' && h.known))) continue
      const d = fit.d + fit.l0 - meanLeft(h)
      const dw = fit.k === 'two' && sureWidth(fit.w) && Math.abs(fit.w - h.w) >= FIT_MIN_DW ? fit.w - h.w : 0
      if (fit.k === 'plain') h.known = b.known = true
      got.set(h, { D: h.left.map(() => d), dw })
      got.set(b, { D: b.left.map(() => -d), dw })
      continue
    }
    const fit = fits[fitKey(h, 'o')]
    if (!fit || fit.k !== 'one' || !h.known || !trusted(fit)) continue
    const off = fit.l0 - meanLeft(h), L = h.sm.length || 1
    got.set(h, { D: h.sm.s.map((s) => Math.max(-2.5, Math.min(2.5, fit.d0 + ((fit.d1 - fit.d0) * s) / L)) + off), dw: sureWidth(fit.w) && Math.abs(fit.w - h.w) >= FIT_MIN_DW ? fit.w - h.w : 0 })
  }
  if (!got.size) return
  const entry = (h) => got.get(h) ?? (h.left ? got.set(h, { D: h.left.map(() => 0), dw: 0 }).get(h) : null)
  const goesOn = []
  for (const { a, b } of conts) if ((got.has(a) || got.has(b)) && entry(a) && entry(b)) goesOn.push([a, b])
  // A piece's lanes are widened only where each piece it goes on into is widened as much, and not at a fork:
  // anywhere else the width would have to be eased, and easing beside the rules' own tapers steps the kerb.
  // Dropped till none clash (a clash can pass along a chain of pieces).
  for (const g of gores) for (const h of [g.from, g.main, g.slip, g.to]) if (h && got.has(h)) got.get(h).dw = 0
  for (let clash = true; clash; ) {
    clash = false
    for (const [a, b] of goesOn) {
      const ea = got.get(a), eb = got.get(b)
      if (Math.abs(a.n * ea.dw - b.n * eb.dw) < 0.1) continue
      clash = clash || !!ea.dw || !!eb.dw
      ea.dw = eb.dw = 0
    }
  }
  const ease = new Map() // half -> {start, end}: the shift it is eased to at either end
  const aim = (h, end, d) => { const e = ease.get(h) ?? {}; e[end] = d; ease.set(h, e) }
  for (const [a, b] of goesOn) {
    const ea = got.get(a), eb = got.get(b), d = (ea.D[ea.D.length - 1] + eb.D[0]) / 2
    aim(a, 'end', d)
    aim(b, 'start', d)
  }
  for (const g of gores) {
    const ends = g.kind === 'diverge' ? [[g.from, 'end'], [g.main, 'start'], [g.slip, 'start']] : [[g.main, 'end'], [g.slip, 'end'], [g.to, 'start']]
    for (const [h, end] of ends) if (h && got.has(h)) aim(h, end, 0)
  }
  for (const [h, { D, dw }] of got) {
    const n = D.length, L = Math.min(FIT_EASE, h.sm.length / 2) || 1, to = ease.get(h) ?? {}
    const d0 = D[0], d1 = D[n - 1]
    for (let i = 0; i < n; i++) {
      const s = h.sm.s[i]
      let d = D[i]
      if (to.start !== undefined) d += (to.start - d0) * Math.max(0, 1 - s / L)
      if (to.end !== undefined) d += (to.end - d1) * Math.max(0, 1 - (h.sm.length - s) / L)
      h.left[i] += d
      h.W[i] += h.n * dw
    }
    h.w += dw
  }
}

/**
 * The lanes as a navigator knows them: each lane of each piece (numbered from the left, with the traffic)
 * and the lanes of the next piece it leads into, where a road goes on, parts or joins. Where a road goes on
 * with fewer lanes, the lane that ends leads into the one beside it on the side it ends on (the side the
 * rules chose: its turn lanes, its gore, else the right); with more, the new lane comes from the one beside
 * it. Where a slip road leaves, the lanes on its side go to it (or, with none of its own, the outermost one
 * also goes to it); where one joins, the mirror. Junctions are left to the turns (not linked here).
 * Returns the links and the lanes that come from nowhere or lead nowhere though their piece goes on.
 */
function laneGraph(halves, gores, conts) {
  const links = []
  const link = (a, i, b, j, kind = 'on') => links.push([a, i, b, j, kind])
  const linked = new Set() // nodes where pieces are linked lane by lane
  for (const { a, b } of conts) {
    linked.add(`${a.seg.id}:${a.dir}>`).add(`${b.seg.id}:${b.dir}<`)
    const anchor = b.start?.anchor ?? a.end?.anchor ?? -1
    const n = Math.min(a.n, b.n)
    // aligned from the edge that holds
    const ai = (j) => (anchor < 0 ? j : a.n - 1 - j), bi = (j) => (anchor < 0 ? j : b.n - 1 - j)
    for (let j = 0; j < n; j++) link(a, ai(j), b, bi(j))
    for (let j = n; j < a.n; j++) link(a, ai(j), b, bi(n - 1), 'ends') // ends: into the lane beside it
    for (let j = n; j < b.n; j++) link(a, ai(n - 1), b, bi(j), 'new') // new: from the lane beside it
  }
  for (const g of gores) {
    const { main: m, slip: r, side, nm } = g
    if (g.kind === 'diverge' && g.from) {
      const a = g.from
      linked.add(`${a.seg.id}:${a.dir}>`).add(`${m.seg.id}:${m.dir}<`).add(`${r.seg.id}:${r.dir}<`)
      // with the slip road to the right, the main road takes a's left lanes, the slip road the rest
      const am = (j) => (side > 0 ? j : a.n - nm + j), mi = (j) => (side > 0 ? j : m.n - nm + j)
      for (let j = 0; j < Math.min(nm, m.n); j++) link(a, am(j), m, mi(j))
      // a lane the main road gains (on the slip road's side) opens out of its lane nearest the slip road
      for (let j = nm; j < m.n; j++) link(a, am(side > 0 ? nm - 1 : 0), m, side > 0 ? j : m.n - 1 - j, 'new')
      // the slip road's lanes, counted from the main road's side: one more on either side than the
      // other opens out of (or closes into) the one beside it; with none of its own, a's outermost one
      const nr = a.n - nm
      const aOut = (k) => (nr ? (side > 0 ? nm + k : nr - 1 - k) : side > 0 ? a.n - 1 : 0), rOut = (k) => (side > 0 ? k : r.n - 1 - k)
      for (let j = 0; j < Math.max(r.n, nr); j++) link(a, aOut(Math.min(j, Math.max(nr, 1) - 1)), r, rOut(Math.min(j, r.n - 1)), 'leaves')
    } else if (g.kind === 'merge' && g.to) {
      const b = g.to
      linked.add(`${b.seg.id}:${b.dir}<`).add(`${m.seg.id}:${m.dir}>`).add(`${r.seg.id}:${r.dir}>`)
      const bm = (j) => (side > 0 ? j : b.n - nm + j), mi = (j) => (side > 0 ? j : m.n - nm + j)
      for (let j = 0; j < Math.min(nm, m.n); j++) link(m, mi(j), b, bm(j))
      // a lane the main road loses (on the slip road's side) closes into its lane nearest the slip road
      for (let j = nm; j < m.n; j++) link(m, side > 0 ? j : m.n - 1 - j, b, bm(side > 0 ? nm - 1 : 0), 'ends')
      const nr = b.n - nm
      const bOut = (k) => (nr ? (side > 0 ? nm + k : nr - 1 - k) : side > 0 ? b.n - 1 : 0), rOut = (k) => (side > 0 ? k : r.n - 1 - k)
      for (let j = 0; j < Math.max(r.n, nr); j++) link(r, rOut(Math.min(j, r.n - 1)), b, bOut(Math.min(j, Math.max(nr, 1) - 1)), 'joins')
    }
  }
  const hasOut = new Set(links.map(([a, i]) => `${a.seg.id}:${a.dir}:${i}`)), hasIn = new Set(links.map(([, , b, j]) => `${b.seg.id}:${b.dir}:${j}`))
  const broken = []
  for (const h of halves) {
    for (let k = 0; k < h.n; k++) {
      if (linked.has(`${h.seg.id}:${h.dir}>`) && !hasOut.has(`${h.seg.id}:${h.dir}:${k}`)) broken.push({ h, k, what: 'leads nowhere' })
      if (linked.has(`${h.seg.id}:${h.dir}<`) && !hasIn.has(`${h.seg.id}:${h.dir}:${k}`)) broken.push({ h, k, what: 'from nowhere' })
    }
  }
  return { links, broken }
}

/** The convex hull of a few points, anticlockwise (Andrew's monotone chain). */
function hull(pts) {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (list) => {
    const out = []
    for (const q of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop()
      out.push(q)
    }
    out.pop()
    return out
  }
  return [...half(p), ...half([...p].reverse())]
}

/** The ways drawn as carriageways (not bus lanes, squares, car park aisles or driveways). */
const isRoad = (w) => w.tags.highway && w.tags.highway !== 'busway' && !w.tags['area:highway'] && w.tags.area !== 'yes' && w.tags.service !== 'parking_aisle' && w.tags.service !== 'driveway'

/**
 * The pieces buildRoads cuts these ways into (junction to junction), by the name their fits go by (less
 * the direction), in lon/lat: so scripts/roads/photo-fit.ts can tell which tile measures which piece.
 */
export function roadPieces(ways) {
  return split(ways.filter(isRoad).map((w) => ({ ...w, xy: w.coords }))).map((s) => ({ key: `${s.id.slice(0, s.id.indexOf(':'))}:${s.nodes[0]}-${s.nodes[s.nodes.length - 1]}`, highway: s.tags.highway, coords: s.lonlat }))
}

export function buildRoads(ways, nodeTagsList, bbox, opts = {}) {
  const P = projector(bbox)
  for (const w of ways) w.xy = w.coords.map(P.to)
  const nodeTags = new Map(nodeTagsList.map((n) => [n.node, n.tags]))
  const roads = ways.filter(isRoad)
  const segs = split(roads)
  const halves = segs.flatMap(halvesOf)
  const { junctions, gores, conts } = rules(halves, nodeTags)
  exitsAlongWays(halves)
  // Where a road just goes on, its two pieces meet square to the same line, the bend's bisector (each
  // piece's tangents are smoothed over its own samples only): else each is cut square to its own end
  // and a bend there steps the kerbs apart by 2 x offset x sin(turn / 2).
  for (const { a, b } of conts) {
    const i = a.sm.t.length - 1, u = a.sm.t[i], v = b.sm.t[0], x = u[0] + v[0], y = u[1] + v[1], l = Math.hypot(x, y)
    if (l > 1e-6) a.sm.t[i] = b.sm.t[0] = [x / l, y / l]
  }
  const graph = laneGraph(halves, gores, conts)
  keepThrough(conts)
  joinedLanes(halves, conts)
  handOn(halves, conts)
  for (const h of halves) profile(h)
  holdToKerb(gores)
  keepApart(halves, gores, conts)
  // The islands and hatched areas mappers drew are drawn where they are on the ground: a
  // carriageway beside one takes its edge from it rather than from its lanes' width.
  const areas = ways.filter((w) => (w.tags['area:highway'] === 'traffic_island' || w.tags['area:highway'] === 'prohibited' || w.tags.traffic_calming === 'island') && w.nodes[0] === w.nodes[w.nodes.length - 1])
  fitToAreas(halves, areas.map((w) => w.xy))
  // With the photo to hand: each road moved and its lanes widened or narrowed to the lines painted on it.
  // Or with what was measured on it before (opts.fits, from roads/photo): the same, without the photo.
  const fits = opts.paint ? measureFits(halves, opts.paint, P) : opts.fits
  if (fits) applyFits(halves, fits, conts, gores)

  const F = []
  const feat = (kind, geom, props = {}) => F.push({ type: 'Feature', properties: { kind, ...props }, geometry: geom })
  const line = (pts) => ({ type: 'LineString', coordinates: pts.map(P.from) })
  const poly = (ring) => ({ type: 'Polygon', coordinates: [[...ring, ring[0]].map(P.from)] })
  // Its level: above ground on a bridge, below in a tunnel (or an underpass), else on the ground.
  const level = (h) => Number(h.tags.layer ?? (h.tags.bridge && h.tags.bridge !== 'no' ? 1 : h.tags.tunnel && h.tags.tunnel !== 'no' ? -1 : 0)) || 0

  // Every carriageway's outline first, so paint that would fall on another one (where OSM draws one
  // street as several ways side by side) is left out instead of crossing it.
  const GRID = 60
  const cells = new Map()
  const cellKey = (x, y) => `${Math.floor(x / GRID)},${Math.floor(y / GRID)}`
  for (const h of halves) {
    const i0 = idxAt(h.sm, h.trim0), i1 = idxAt(h.sm, h.sm.length - h.trim1)
    if (i1 - i0 < 1) continue
    // Each kerb as built round a sharp bend (see kerb), unfolded within a loop of twice the road's width.
    const most = 2 * Math.max(...h.W.slice(i0, i1 + 1)) + 4
    const ring = [...kerb(h, i0, i1, (i) => h.left[i], most), ...kerb(h, i0, i1, (i) => h.left[i] + h.W[i], most).reverse()]
    // A sliver left between two junctions close together (under 2 m²) is covered by them: not drawn.
    let area = 0
    for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) area += (ring[b][0] + ring[a][0]) * (ring[b][1] - ring[a][1])
    if (Math.abs(area / 2) < 2) continue
    h.ring = ring
    const xs = h.ring.map((p) => p[0]), ys = h.ring.map((p) => p[1])
    h.box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
    for (let gx = Math.floor(h.box[0] / GRID); gx <= Math.floor(h.box[2] / GRID); gx++) {
      for (let gy = Math.floor(h.box[1] / GRID); gy <= Math.floor(h.box[3] / GRID); gy++) {
        const k = `${gx},${gy}`
        if (!cells.has(k)) cells.set(k, [])
        cells.get(k).push(h)
      }
    }
  }

  const covered = (p, h) => {
    for (const o of cells.get(cellKey(p[0], p[1])) ?? []) {
      if (o.seg === h.seg || level(o) !== level(h)) continue
      if (p[0] < o.box[0] || p[0] > o.box[2] || p[1] < o.box[1] || p[1] > o.box[3]) continue
      if (inRing(p, o.ring)) return true
    }
    return false
  }

  // Where a slip road parts from its road (or joins it) the two run side by side a while with only paint between
  // them: the gap is paved, one surface with both, from where they part until it is wider than a lane or a mapped
  // island starts (beyond, the ground of the island between them). Where they part slowly the chevrons painted
  // between them go on further: paved on up to GORE_LANES lanes wide, as long as it widens no faster than
  // GORE_SPREAD and no island or other road lies across it. Not an island drawn (see DRAW_GORES). Found
  // here, drawn with the gores below: the edge lines of the slip road stop where they would lie on it.
  const islands = areas.filter((w) => w.tags['area:highway'] !== 'prohibited').map((w) => w.xy)
  const gapPaving = []
  for (const { main, slip, side, kind, from, to } of gores) {
    if (!main.ring || !slip.ring || level(main) !== level(slip)) continue
    const lane = Math.max(main.w, slip.w, 3.5)
    // Another road's carriageway at this point (not the two, nor the road they part from or join).
    const onRoad = (p) => (cells.get(cellKey(p[0], p[1])) ?? []).some((o) => o !== main && o !== slip && o !== from && o !== to && level(o) === level(main) &&
      p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3] && inRing(p, o.ring))
    const fromEnd = kind !== 'diverge'
    const edgeIdx = (h, s) => idxAt(h.sm, fromEnd ? h.sm.length - s : s)
    const edgeOf = (h, i, own) => right(h.sm, i, (side > 0) === own ? h.left[i] + h.W[i] : h.left[i])
    const edgeAt = (h, s, own) => edgeOf(h, edgeIdx(h, s), own)
    // The edge through every sample of the piece between two of those taken every STEP m: the samples (OSM's
    // nodes among them) are not STEP m apart everywhere, and a chord across a bend leaves a crack beside it.
    const along = (h, s0, s1, own) => {
      const i0 = edgeIdx(h, s0), i1 = edgeIdx(h, s1), out = []
      for (let i = i0; ; i += Math.sign(i1 - i0)) { out.push(edgeOf(h, i, own)); if (i === i1) break }
      return out
    }
    const near = (h) => (fromEnd ? h.trim1 : h.trim0), far = (h) => h.sm.length - (fromEnd ? h.trim0 : h.trim1)
    const A = [], B = [], gaps = [], s0 = Math.max(near(main), near(slip))
    let apart = false, wide = null
    for (let s = s0; s <= Math.min(far(main), far(slip)); s += STEP) {
      const a = edgeAt(main, s, true), b = edgeAt(slip, s, false), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], gap = len(sub(a, b))
      if ((apart = islands.some((r) => inRing(m, r)))) break
      if (gap > lane) {
        // Past a lane wide: only while it widens slowly, and with nothing else across it.
        const back = gaps.length >= 4 ? gaps[gaps.length - 4] : 0
        wide ??= s
        if ((apart = wide - s0 > GORE_NEAR || s - wide > GORE_ON)) break
        const across = [0.25, 0.5, 0.75].map((u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u])
        if ((apart = gap > GORE_LANES * lane || gap - back > GORE_SPREAD * 4 * STEP || across.some((p) => onRoad(p) || islands.some((r) => inRing(p, r))))) break
      }
      A.push(a)
      B.push(b)
      gaps.push(gap)
    }
    if (A.length < 2) continue
    const sEnd = s0 + (A.length - 1) * STEP, AA = along(main, s0, sEnd, true), BB = along(slip, s0, sEnd, false)
    if (!apart) {
      gapPaving.push({ main, slip, kind, A, B, edge: AA, ring: [...AA, ...BB.reverse()], layer: level(main) })
      continue
    }
    // It ends round the island's nose: the end bowed back between the two edges, not cut straight across.
    const a = A[A.length - 1], b = B[B.length - 1], d = sub(a, A[A.length - 2]), dl = len(d) || 1, gap = len(sub(a, b))
    const Q = [(a[0] + b[0]) / 2 - (d[0] / dl) * gap, (a[1] + b[1]) / 2 - (d[1] / dl) * gap]
    const nose = []
    for (let k = 1; k < 8; k++) {
      const u = k / 8
      nose.push([(1 - u) ** 2 * a[0] + 2 * (1 - u) * u * Q[0] + u * u * b[0], (1 - u) ** 2 * a[1] + 2 * (1 - u) * u * Q[1] + u * u * b[1]])
    }
    gapPaving.push({ main, slip, kind, A, B, edge: AA, ring: [...AA, ...nose, ...BB.reverse()], layer: level(main) })
  }
  // A lane ended by paint beside a gore (see rules: `hatched`): its room is hatched, one surface with the road, from
  // where it narrows on the wider piece along the narrower one to the gore, out to where the lane's kerb was; by the
  // gore no further than the other road's kerb. The ground between the two roads begins only beyond it.
  const hatchPaving = []
  for (const { main, slip, side, kind } of gores) {
    for (const [h, own, o] of [[main, true, slip], [slip, false, main]]) {
      const x = h.hatched, fromEnd = kind !== 'diverge'
      if (!x || !h.ring || !o.ring || !x.wide.ring || level(h) !== level(o) || x.at === (fromEnd ? 'end' : 'start')) continue
      const out = (side > 0) === own ? 1 : -1
      if (out !== x.side) continue
      const kerbOf = (g, i, sg) => (sg > 0 ? g.left[i] + g.W[i] : g.left[i])
      // From the gore's node, s m along a piece.
      const sOf = (g, i) => (fromEnd ? g.sm.length - g.sm.s[i] : g.sm.s[i])
      const oFar = o.sm.length - (fromEnd ? o.trim0 : o.trim1)
      // Only where the narrower piece runs beside the other road all the way from the gore to the lane's end (no
      // further from it than the lane and a gore's paving): a piece that curves off on its own (a loop) keeps its kerb.
      if (oFar < 0.8 * h.sm.length) continue
      const most = x.width + GORE_LANES * Math.max(h.w, o.w, 3.5)
      const inner = [], outer = []
      const n = h.sm.p.length
      let beside = true
      for (let k = 0; k < n; k++) {
        const i = fromEnd ? n - 1 - k : k, s = sOf(h, i)
        if (s < (fromEnd ? h.trim1 : h.trim0)) continue
        const at = kerbOf(h, i, out), full = kerbOf(h, i, -out) + out * x.wide.width
        let w = Math.max(0, (full - at) * out)
        if (s <= oFar) {
          const j = idxAt(o.sm, fromEnd ? o.sm.length - s : s)
          const gap = len(sub(right(h.sm, i, at), right(o.sm, j, kerbOf(o, j, -out))))
          if (gap > most) { beside = false; break }
          w = Math.min(w, gap)
        }
        inner.push(right(h.sm, i, at))
        outer.push(right(h.sm, i, at + out * w))
      }
      if (!beside) continue
      // The wider piece, back from the node over the taper where the lane closes.
      const g = x.wide, m = g.sm.p.length
      for (let k = 0; k < m; k++) {
        const i = x.at === 'start' ? m - 1 - k : k
        const at = kerbOf(g, i, out), full = kerbOf(g, i, -out) + out * g.width, w = (full - at) * out
        if (w < 0.05 && k > 0) break
        inner.push(right(g.sm, i, at))
        outer.push(right(g.sm, i, at + out * Math.max(0, w)))
      }
      if (inner.length > 1) hatchPaving.push({ ring: [...inner, ...outer.reverse()], layer: level(h) })
    }
  }
  // Which of two pieces whose asphalt meets keeps its edge line there: the road over a slip road leaving or
  // joining it; else the one with more lanes; else either, the same one every time.
  const outranks = (h, o) => {
    for (const g of gores) {
      if (g.slip === o && (g.main === h || g.from === h || g.to === h)) return true
      if (g.slip === h && (g.main === o || g.from === o || g.to === o)) return false
    }
    return h.n !== o.n ? h.n > o.n : h.seg.id < o.seg.id
  }
  // Which pieces have edge lines along their kerbs, as Baltic roads are painted (the photos show them on the
  // A10 and A11 in town at 50 km/h as much as out of it): motorways and trunk roads whatever their limit; a
  // primary road where it is faster than 50 km/h, or where it is one carriageway of a divided road with no
  // pavement (OSM's sidewalk=no: an arterial road, not a street); any other bridge only out of town, faster than
  // 70 km/h. A town's streets run kerb to kerb with no line along the kerb: a primary road at 50 otherwise, and
  // the classes below.
  // A slip road is painted as the road it leaves or joins (its own limit is only the bend's).
  const kmh = (t) => {
    const v = t.maxspeed
    if (!v) return null
    const n = parseFloat(v)
    return Number.isFinite(n) ? (/mph/.test(v) ? n * 1.6 : n) : /urban|living|walk/.test(v) ? 50 : /rural|trunk|motorway/.test(v) ? 90 : null
  }
  const noPavement = (t) => (t.sidewalk ?? t['sidewalk:both']) === 'no' || (t['sidewalk:left'] === 'no' && t['sidewalk:right'] === 'no')
  const ownLined = (h) => {
    const hw = h.tags.highway
    if (MAJOR.test(hw)) return true
    if (/^primary/.test(hw) && ((kmh(h.tags) ?? 50) > 50 || (!h.twoWay && noPavement(h.tags)))) return true
    return level(h) > 0 && (kmh(h.tags) ?? 50) > 70
  }
  // Out of town (for the rhythm of its lines, see fastRoad): a motorway, or a trunk road or bridge faster than
  // 70 km/h (with no limit mapped, a trunk road is taken as out of town and any other as in it).
  const ownFast = (h) => /^motorway/.test(h.tags.highway) || ((MAJOR.test(h.tags.highway) || level(h) > 0) && (kmh(h.tags) ?? (/^trunk/.test(h.tags.highway) ? 90 : 50)) > 70)
  const asRoad = (own) => {
    const memo = new Map()
    return (h) => {
      if (memo.has(h)) return memo.get(h)
      let v = own(h)
      if (/_link$/.test(h.tags.highway) && !/^motorway/.test(h.tags.highway)) {
        const roads = gores.filter((g) => g.slip === h).flatMap((g) => [g.main, g.from, g.to]).filter((o) => o && o !== h && !/_link$/.test(o.tags.highway))
        if (roads.length) v = roads.some(own)
      }
      memo.set(h, v)
      return v
    }
  }
  const lined = asRoad(ownLined), outOfTown = asRoad(ownFast)
  // Only a piece that has edge lines takes the line at a seam; beside one without, a piece keeps its own.
  // Where the paved gap beside a slip road has opened, the chevrons painted on it have a solid line on both
  // sides: the road's edge line and the slip road's. Only where the two edges are still closer than
  // GORE_SPLIT m (by the nose, where the two lines come out of one) does the road's line serve for both.
  const GORE_SPLIT = 0.5
  // On an island or hatched area mappers drew (on that level): no edge line runs through one (theirs is the paint).
  const onAreas = areas.map((w) => {
    const xs = w.xy.map((p) => p[0]), ys = w.xy.map((p) => p[1])
    return { ring: w.xy, layer: Number(w.tags.layer ?? 0) || 0, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] }
  })
  const onArea = (p, lv) => onAreas.some((a) => a.layer === lv && p[0] >= a.box[0] && p[0] <= a.box[2] && p[1] >= a.box[1] && p[1] <= a.box[3] && inRing(p, a.ring))
  const toEdge = (p, e) => {
    let best = Infinity
    for (let k = 1; k < e.length; k++) {
      const d = sub(e[k], e[k - 1]), L = d[0] * d[0] + d[1] * d[1] || 1e-9
      const t = Math.max(0, Math.min(1, ((p[0] - e[k - 1][0]) * d[0] + (p[1] - e[k - 1][1]) * d[1]) / L))
      best = Math.min(best, len(sub(p, [e[k - 1][0] + t * d[0], e[k - 1][1] + t * d[1]])))
    }
    return best
  }

  // ---- what is painted on the way into a junction, placed from where its signals and crossings are ----------
  // OSM puts a junction's lights on the nodes where each road stops (a few metres out, with the way they face),
  // and the crossings where people cross, not on the junction's own node. The stop line, the arrows and the end
  // of the lane lines are placed from those: the stop line just before the zebra the lights guard, the arrows
  // back from it along the road (into the piece before, when the last one is short), never on a zebra.
  const jAtNode = new Map(junctions.map((j) => [j.node, j]))
  // Where each node of a piece lies along it, metres (as sample() measures it).
  const nodeS = (h) => {
    if (h.nodeS) return h.nodeS
    const out = [0]
    for (let k = 1; k < h.pts.length; k++) out.push(out[k - 1] + len(sub(h.pts[k], h.pts[k - 1])))
    return (h.nodeS = out)
  }
  // The piece a road goes on from (lane by lane, at a node that is no junction), if just one.
  const prevOn = new Map()
  for (const [a, , b, , kind] of graph.links) if (kind === 'on' && a !== b) prevOn.set(b, prevOn.has(b) && prevOn.get(b) !== a ? null : a)
  const before = (h) => (h.trim0 > 0 || jAtNode.has(h.from) ? null : prevOn.get(h) ?? null)
  // A side road (a yard road, or a lesser street OSM gives no lanes) meeting a road that goes straight on: the
  // road's lines are not cut there, only broken to dashes across its mouth (unless lights stand there), and a
  // crossing or lights just past it are the next junction's.
  const CLASS_RANK = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street', 'service']
  const rank = (h) => {
    const r = CLASS_RANK.indexOf(h.tags.highway?.replace(/_link$/, ''))
    return r < 0 ? CLASS_RANK.length : r
  }
  const sideRoads = new Map() // junction node -> the roads through it and the side roads
  for (const j of junctions) {
    const cont = j.cont ?? []
    if (!cont.length || j.signals) continue
    const through = [...new Set(cont.flatMap((p) => [p.a, p.b]))]
    const segs = new Set(through.map((h) => h.seg))
    if (!through.every((h) => h.known) || cont.some((p) => p.a.n !== p.b.n || p.a.twoWay !== p.b.twoWay)) continue
    const top = Math.min(...through.map(rank))
    const others = j.ends.map((e) => e.h).filter((h) => !segs.has(h.seg))
    if (others.length && others.every((h) => h.tags.highway === 'service' || (!h.known && rank(h) > top))) sideRoads.set(j.node, [...through, ...others])
  }
  // A junction a node lies past (on the piece out of it): one with only side roads off does not count.
  const behind = (p) => jAtNode.has(p.from) && !sideRoads.has(p.from)
  // The road back from a piece's end: each piece and how far its end lies before the first one's.
  const chainBack = (h, most) => {
    const out = []
    for (let p = h, off = 0; p && p.ring && off < most && out.length < 6 && !out.some((c) => c.p === p); off += p.sm.length, p = before(p)) out.push({ p, off })
    return out
  }
  const tagsOf = (n) => nodeTags.get(n) ?? {}
  const zebraTags = (t) => t.highway === 'crossing' && t.crossing !== 'unmarked' && t.crossing !== 'no' && t['crossing:markings'] !== 'no'
  const signalTags = (t) => t.highway === 'traffic_signals' || t.crossing === 'traffic_signals'
  // Lights facing this way: traffic_signals:direction (or direction) forward or backward along the way, or not said.
  const facing = (t, h) => {
    const d = t['traffic_signals:direction'] ?? t.direction
    return d === 'forward' ? h.dir === 1 : d === 'backward' ? h.dir === -1 : true
  }
  // The nodes along the road back from a piece's end (not the junction nodes at its two ends): `d`, metres
  // before the end. One that lies nearer the junction behind the piece than the one ahead is that one's.
  const nodesBack = (h, most) => {
    const out = []
    for (const { p, off } of chainBack(h, most)) {
      const S = nodeS(p)
      for (let k = jAtNode.has(p.from) ? 1 : 0; k < p.nodes.length - 1; k++) {
        const d = off + p.sm.length - S[k]
        if (d > most) continue
        // Within 30 m past a junction with lights, a crossing or lights facing no way said are that junction's;
        // past one without, lights (or a crossing with them) are still the next one's.
        const t = tagsOf(p.nodes[k]), lights = jAtNode.get(p.from)?.signals
        if (behind(p) && S[k] < p.sm.length / 2 && (lights || !signalTags(t))) continue
        if (lights && S[k] - p.trim0 < 30 && !(t['traffic_signals:direction'] ?? t.direction)) continue
        out.push({ p, s: S[k], d, t, node: p.nodes[k] })
      }
    }
    return out
  }
  // Where on the road back from a piece's end a point `d` m before it lies: the piece and how far along it.
  const atBack = (h, d, clear = 1) => {
    for (const { p, off } of chainBack(h, d + 1)) {
      const s = p.sm.length - (d - off)
      if (s <= p.sm.length + 1e-6 && s >= p.trim0 + clear) return { p, s }
    }
    return null
  }
  // The zebras on every piece, metres along it (those within a cut-back too: drawn on the junction's paving).
  for (const h of halves) {
    const S = nodeS(h)
    h.zebras = []
    // (and one where the road only goes on from one way to the next: half of it on each piece)
    h.zebraNodes = []
    for (let k = 0; k < h.nodes.length; k++) {
      const end = k === 0 ? h.from : k === h.nodes.length - 1 ? h.to : null
      if (!zebraTags(tagsOf(h.nodes[k])) || (end != null && (jAtNode.has(end) || h.nodes.length < 2))) continue
      h.zebras.push(S[k])
      h.zebraNodes.push(h.nodes[k])
    }
  }
  const ZEBRA = 2 // half a zebra's length along the road
  const zebraRects = [] // each zebra drawn, for cutting the lines over it (below)
  const zebraSpecs = [] // each zebra to draw, found with its piece
  const used = new Set() // lights and crossings taken by the junction ahead of them
  for (const h of halves) {
    const j = jAtNode.get(h.to)
    if (!h.ring || !j || h.trim1 <= 0 || h.roundabout) continue
    const near = Math.max(30, h.trim1 + 20)
    const back = nodesBack(h, near)
    // Lights for this way within about 30 m, or on the junction's own node.
    const own = back.filter((x) => signalTags(x.t) && facing(x.t, x.p))
    const signals = j.signals || own.length > 0
    // A yard road into a junction with lights, none of its own: no stop line made up.
    if (!signals || (!h.known && h.tags.highway === 'service' && !own.length)) continue
    // A short piece inside a junction (from one of its nodes to the next) with no lights of its own: the
    // traffic stopped before it already.
    if (!own.length && behind(h) && h.sm.length < 30) continue
    h.lit = true
    for (const x of own) used.add(`${x.node}:${x.p.seg.id}:${x.p.dir}`)
    // The zebra the lights guard: the farthest out within that reach. The stop line 1.5 m before it.
    const zs = back.filter((x) => zebraTags(x.t) && x.d >= ZEBRA)
    for (const x of zs) used.add(`${x.node}:${x.p.seg.id}:${x.p.dir}`)
    const z = zs.reduce((m, x) => (!m || x.d > m.d ? x : m), null)
    const at = atBack(h, z ? z.d + ZEBRA + 1.5 : h.trim1 + 1)
    if (!at) continue
    // The way the road comes in: from 20 m back along it (the piece before, if need be).
    const far = atBack(h, (z ? z.d + ZEBRA + 1.5 : h.trim1 + 1) + 20, 0)
    at.p.stops = [...(at.p.stops ?? []), { s: at.s, to: Infinity, from: far ? far.p.sm.p[idxAt(far.p.sm, far.s)] : null }]
    // Past the stop line no lane lines: the pieces after it on the way to the junction have none.
    for (const { p } of chainBack(h, z ? z.d + ZEBRA + 1.5 : 0)) {
      if (p === at.p) break
      p.noLanes = true
    }
    h.lead = z ? z.d + ZEBRA + 1.5 : h.trim1
    h.leadByZebra = !!z
  }
  // Lights at a crossing between junctions: a stop line 1.5 m before its zebra, each way.
  for (const h of halves) {
    if (!h.ring) continue
    const S = nodeS(h)
    for (let k = 1; k < h.nodes.length - 1; k++) {
      const t = tagsOf(h.nodes[k])
      if (t.crossing !== 'traffic_signals' || !facing(t, h) || used.has(`${h.nodes[k]}:${h.seg.id}:${h.dir}`)) continue
      // Just past a junction: the junction's lights hold the traffic there.
      if ((behind(h) && S[k] < h.trim0 + 20) || (jAtNode.get(h.from)?.signals && S[k] < h.trim0 + 30)) continue
      const s = S[k] - (zebraTags(t) ? ZEBRA + 1.5 : 1.5)
      if (s < h.trim0 + 1 || s > h.sm.length - h.trim1 - 1) continue
      h.stops = [...(h.stops ?? []), { s, to: S[k], from: h.sm.p[idxAt(h.sm, Math.max(0, s - 20))] }]
    }
  }
  // Where the paint on the way into a junction ends (the stop line, else a zebra just before the junction, else
  // the cut-back), metres before the piece's end.
  for (const h of halves) {
    if (h.lead != null || !h.ring) continue
    h.lead = h.trim1
    if (!jAtNode.has(h.to) || h.trim1 <= 0) continue
    const zs = nodesBack(h, Math.max(30, h.trim1 + 20)).filter((x) => zebraTags(x.t) && x.d >= ZEBRA)
    if (zs.length) {
      h.lead = Math.max(...zs.map((x) => x.d)) + ZEBRA + 1
      h.leadByZebra = true
    }
  }
  const mouths = new Set([...sideRoads].filter(([, hs]) => hs.every((h) => !h.lit)).map(([node]) => node))
  // Turn arrows in every lane before a junction, 18 m out (from a zebra-guarded stop line, 14 m) and again 37 m
  // further back where there is room; never where a lane is already narrowing away (an arrow saying a lane ends
  // goes before it does), and 3 m clear of any zebra. Measured back along the road: a short last piece and the
  // one before it carry them (the one before if it has as many lanes and no turns of its own).
  // Before a slip road parting (h.exits) a turn that way is the slanting exit arrow, and a short piece
  // up to it still gets its arrows: the lanes choose there, whatever the piece's length.
  const arrowsAt = new Map()
  const order = [...halves].sort((a, b) => Number(jAtNode.has(b.to)) - Number(jAtNode.has(a.to)))
  for (const h of order) {
    if (!h.ring || !h.turns || h.turns.length !== h.n) continue
    const chain = chainBack(h, 120)
    if (chain.reduce((t, c) => t + c.p.sm.length, 0) <= (h.exits ? 24 : 40)) continue
    const slant = h.exits > 0 ? { right: 'slight_right', sharp_right: 'slight_right' } : h.exits < 0 ? { left: 'slight_left', sharp_left: 'slight_left' } : {}
    // Where the road only goes on and the only paint ahead is a lane merging, that lane has its arrow, the rest none.
    const marked = h.turns.flat().filter((d) => d !== 'through' && d !== 'none')
    const mergeOnly = h.trim1 === 0 && marked.length > 0 && marked.every((d) => /^merge_to_/.test(d))
    const placed = []
    for (const back of h.leadByZebra ? [14, 51] : [18, 55]) {
      // The first one, where the road back has no room for it there: as near the stop line as 5 m (its head 2.5 m off)
      // (and its tail then only 1 m clear of the cut-back behind).
      let at = atBack(h, h.lead + back, 6), clear = 6
      for (let b = back - 3; !at && back < 50 && b >= 5; b -= 3) {
        at = atBack(h, h.lead + b, 3.5)
        clear = 3.5
      }
      if (!at) continue
      const { p } = at
      // (one with turns of its own has its own arrows, placed for it)
      const turns = p === h ? h.turns : p.n === h.n && !p.turns ? h.turns : null
      if (!turns) continue
      let s = at.s
      const full = p.n * p.w * 0.97
      // Off a zebra by 3 m (the arrow is 5 m long): moved back.
      for (let k = 0; k < 4; k++) {
        const z = p.zebras.find((z) => Math.abs(z - s) < ZEBRA + 3 + 2.5)
        if (z == null) break
        s = z - (ZEBRA + 3 + 2.5)
      }
      // (as wide as its lanes: a lane taken narrower beside another road, see keepApart, is open all the same)
      while (s > p.trim0 + clear && p.W[idxAt(p.sm, s)] + (p.narrowed?.[idxAt(p.sm, s)] ?? 0) < full) s -= 4
      if ((clear === 6 ? s <= p.trim0 + 6 : s < p.trim0 + clear) || p.zebras.some((z) => Math.abs(z - s) < ZEBRA + 3 + 2.5)) continue
      const d = chain.find((c) => c.p === p).off + p.sm.length - s
      const there = arrowsAt.get(p) ?? []
      if (placed.some((x) => Math.abs(x - d) < 25) || there.some((x) => Math.abs(x.s - s) < 20)) continue
      placed.push(d)
      there.push({ s, turns, slant, mergeOnly })
      arrowsAt.set(p, there)
    }
  }

  // How a road's lines are painted follows the road, not only its lane count. A fast road (out of town: see
  // outOfTown, or one faster than 60 km/h; with no limit mapped, a motorway or trunk road) has
  // the long rhythm, 3 m of paint on 9 m, and a double line between its directions once it has four lanes;
  // a town's street the short one, 2 m on 6 m, and one solid line however many lanes it has.
  const fastRoad = (h) => outOfTown(h) || (kmh(h.tags) ?? (MAJOR.test(h.tags.highway) ? 90 : 50)) > 60
  // Before a dashed line turns solid at a junction, the approach line warns of it: long dashes, short gaps.
  const approachOf = (h) => (fastRoad(h) ? 50 : 30)
  // lane_markings=no: no lines on it at all. A plain street (residential, unclassified, living street) is
  // painted down the middle only where it has three lanes or more, turn lanes, or lane_markings=yes; with
  // two it is just asphalt. (A line the photo shows on a street OSM gives no lanes for is kept: see above.)
  const unmarked = (h) => h.tags.lane_markings === 'no'
  const osmLanes = (t) => t.lanes != null || t['lanes:forward'] != null || t['lanes:backward'] != null || !!(t['turn:lanes'] ?? t['turn:lanes:forward'] ?? t['turn:lanes:backward'])
  const turnTagged = (t) => !!(t['turn:lanes'] ?? t['turn:lanes:forward'] ?? t['turn:lanes:backward'] ?? t['turn:lanes:both_ways'])
  const centreless = (h) =>
    unmarked(h) ||
    (/^(residential|unclassified|living_street)$/.test(h.tags.highway) && osmLanes(h.tags) && h.tags.lane_markings !== 'yes' && h.n + (h.opposite ?? 0) < 3 && !turnTagged(h.tags))
  for (const h of halves) {
    const { sm } = h
    if (!h.ring) continue
    const i0 = idxAt(sm, h.trim0), i1 = idxAt(sm, sm.length - h.trim1)
    const lv = level(h)
    const fast = fastRoad(h)
    // The asphalt.
    feat('carriageway', poly(h.ring), { layer: lv, highway: h.tags.highway })
    // Other pieces' asphalt at a point, on this piece's level (a road beside it, or across its end).
    const othersAt = (p) => (cells.get(cellKey(p[0], p[1])) ?? []).filter((o) => o.seg !== h.seg && level(o) === lv && p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3] && inRing(p, o.ring))
    // Whether another piece's asphalt at a point passes `test` (tried before the point is looked for on it).
    const anyAt = (p, test) => (cells.get(cellKey(p[0], p[1])) ?? []).some((o) => o.seg !== h.seg && level(o) === lv && p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3] && test(o) && inRing(p, o.ring))
    // The paved gap beside a slip road this piece edges, at a point.
    const inGap = (p) => gapPaving.some((g) => g.layer === lv && (g.main === h || g.slip === h) && inRing(p, g.ring))
    // Runs of the samples i0..i1 a test keeps, each drawn (a run shorter than 6 m is a stub: left out).
    const runs = (keep, draw) => {
      let run = []
      const flush = () => {
        if (run.length > 1 && sm.s[run[run.length - 1]] - sm.s[run[0]] >= 6) draw(run)
        run = []
      }
      for (let i = i0; i <= i1; i++) {
        if (keep(i)) run.push(i)
        else flush()
      }
      flush()
    }
    // No pavements are drawn: beside the road they read as a second road. A bridge's parapets: along the
    // deck's outer edges, at the asphalt's edge (a pavement is not drawn, so neither is the ground it takes),
    // not down the middle of a two-way bridge, and not where another piece's deck lies against it (one deck).
    if (lv > 0) {
      for (const side of h.twoWay ? ['right'] : ['right', 'left']) {
        const edge = (i) => (side === 'right' ? h.left[i] + h.W[i] : h.left[i]), out = side === 'right' ? 0.6 : -0.6
        runs((i) => { const p = right(sm, i, edge(i) + out); return !othersAt(p).length && !inGap(p) }, (run) => feat('parapet', line(run.map((i) => right(sm, i, edge(i)))), { layer: lv }))
      }
    }
    // Lane lines, measured from the held edge so the lane that opens or closes is the one that narrows. A
    // roundabout's ring has the lanes OSM gives it, however wide it is drawn: no line made up from its width.
    const nMax = h.roundabout ? h.n : Math.max(h.n, Math.round(Math.max(...h.W.slice(i0, i1 + 1)) / h.w))
    const signals = !!h.lit || junctions.some((j) => j.node === h.to && j.signals)
    // Solid before a junction with lights, or one the turn lanes turn at: not one the road goes on through with
    // the same turn lanes (they are for a junction further on; a side street only meets it here).
    const goesOn = jAtNode.get(h.to)?.cont?.find((p) => p.a === h)?.b
    const turnsHere = !!h.turns && !(goesOn?.turns && goesOn.turns.join('|') === h.turns.join('|'))
    const solidFrom = h.trim1 > 0 && (turnsHere || signals) ? sm.length - h.trim1 - 25 : Infinity
    // No lane lines past a stop line (to the junction, or over a crossing with lights to its zebra).
    const stopped = (s) => !!h.noLanes || (h.stops ?? []).some((x) => s > x.s && s <= x.to + 0.01)
    // Lanes the piece already has where it starts; a line beyond them is one that opens on the way.
    const nStart = Math.round(h.W[i0] / h.w)
    // The lanes there all along, kerb to kerb: a line beyond them is beside a lane that opens or closes on the
    // piece (at either end) or one its width makes room for. Such a line is drawn only where the lane beyond it
    // is at least half a lane wide (not along the kerb's gutter before it opens, nor after it has closed).
    const gutter = h.twoWay ? GUTTERS / 2 : GUTTERS
    const nAll = Math.min(h.n, ...[h.start, h.end].filter(Boolean).map((c) => Math.round(c.width / h.w)))
    // A lane's width here: where keepApart took the lanes narrower, each its share, so the lines stay parallel to
    // the kerbs (not the lane at the far side taking all of it, its line drifting across).
    const lw = (i) => h.w - (h.narrowed?.[i] ?? 0) / h.n
    const beyond = (i, k) => h.W[i] - k * lw(i) - gutter // the lanes beyond line k, without the kerb's gutter
    // Where a lane that leaves or joins with a slip road runs beside the others: behind a block line. Beside a
    // lane opening before a fork or closing after a join, as far as it is a lane (its taper, on every piece it
    // is handed on to); beside a lane of its own that leaves, along it, from where it opened on the piece, else
    // BLOCK_MOST m back from the fork; beside a lane marked to merge that runs on to where one opens again (see
    // keepThrough), the whole piece. Never past a zebra, nor into a junction (the lines stop at its edge).
    // (A lane closing in a taper is beside the line measured from the edge held there: where the lines are measured
    // from the other edge, as on a piece narrowing again on that side at its other end, there is no line beside it.)
    let blockSpan = null
    if (h.block && (!h.block.taper || h[h.block.at]?.anchor === h.anchorSide)) {
      const most = h.block.all || h.block.taper || nStart < h.n ? Infinity : BLOCK_MOST
      // (A zebra at the fork or join itself only stops the line short of it.)
      if (h.block.at === 'end') {
        const to = sm.length - h.trim1, atFork = (z) => z >= to - ZEBRA - 1
        blockSpan = [Math.max(sm.length - most, ...h.zebras.filter((z) => z < to && !atFork(z)).map((z) => z + ZEBRA)), Math.min(Infinity, ...h.zebras.filter(atFork).map((z) => z - ZEBRA))]
      } else {
        const atJoin = (z) => z <= h.trim0 + ZEBRA + 1
        blockSpan = [Math.max(-Infinity, ...h.zebras.filter(atJoin).map((z) => z + ZEBRA)), Math.min(most, ...h.zebras.filter((z) => z > h.trim0 && !atJoin(z)).map((z) => z - ZEBRA))]
      }
    }
    const approachFrom = solidFrom - approachOf(h)
    for (let k = 1; h.known && !unmarked(h) && k < nMax; k++) {
      const kLeft = h.anchorSide < 0 ? k : nMax - k
      const off = (i) => (h.anchorSide < 0 ? h.left[i] + k * lw(i) : h.left[i] + h.W[i] - k * lw(i))
      const half = k >= nAll ? h.w / 2 : 0.4 - gutter
      const inside = (i) => off(i) > h.left[i] + 0.4 && off(i) < h.left[i] + h.W[i] - 0.4 && beyond(i, k) >= half && !stopped(sm.s[i]) && !covered(right(sm, i, off(i)), h)
      // Solid before the junction between lanes there all along, and beside a lane that opens on the way once it
      // is fully open: only its taper stays dashed. A line that turns solid has the approach dashes before that.
      const dashAt = (i) => {
        const s = sm.s[i]
        if (blockSpan && h.block.kLeft === kLeft && s >= blockSpan[0] && s <= blockSpan[1]) return 'block'
        if (s >= approachFrom && (k < nStart || beyond(i, k) >= h.w * 0.9)) return s >= solidFrom ? 'solid' : 'approach'
        return fast ? 'long' : 'short'
      }
      let run = []
      const flush = () => {
        if (run.length > 1) feat('lane-line', line(run.map((i) => right(sm, i, off(i)))), { layer: lv, dash: dashAt(run[0]) })
        run = []
      }
      for (let i = i0; i <= i1; i++) {
        if (!inside(i) || (run.length && dashAt(run[0]) !== dashAt(i))) flush()
        if (inside(i)) run.push(i)
      }
      flush()
    }
    // The line between the two directions of a two-way road, on its forward half only. A plain street with none
    // down its middle (see centreless) still has its solid part on the way into a junction with a busier road (one
    // of a higher class), as the photos show: only that, no dashes before it.
    const plain = centreless(h)
    if (h.known && h.twoWay && h.dir === 1 && h.opposite && !unmarked(h)) {
      const n = h.n + h.opposite
      // A dashed one is solid over the last 25 m before a junction either way has lights or turn lanes at
      // (from where the paint there ends), not where a side road only meets it; the approach dashes before that.
      const back = halves.find((o) => o.seg === h.seg && o.dir === -1)
      const turning = (o) => o.turns?.some((dirs) => dirs.some((d) => d !== 'through' && d !== 'none'))
      const busier = (o) => jAtNode.get(o.to)?.ends.some((e) => e.h.seg !== o.seg && rank(e.h) < rank(o))
      const ends = (o) => o && o.trim1 > 0 && jAtNode.has(o.to) && !mouths.has(o.to) && (plain ? busier(o) : o.lit || turning(o))
      const solidTo = n < 4 && ends(back) ? back.lead + 25 : -Infinity
      const solidOn = n < 4 && ends(h) ? sm.length - h.lead - 25 : Infinity
      const ap = approachOf(h)
      const dash = (s) =>
        n >= 4 ? (fast ? 'double' : 'solid') : s <= solidTo || s >= solidOn ? 'solid' : s <= solidTo + ap || s >= solidOn - ap ? 'approach' : fast ? 'long' : 'short'
      let run = []
      // With a lane both ways share down the middle (lanes:both_ways), a line along each side of it, at each
      // half's edge (just on its asphalt), not one down the middle of it.
      const flush = () => {
        if (run.length > 1 && (!plain || dash(sm.s[run[0]]) === 'solid')) for (const off of h.centre > 0 ? [-h.centre - 0.1, h.centre + 0.1] : [0]) feat('centre-line', line(run.map((i) => right(sm, i, off))), { layer: lv, dash: dash(sm.s[run[0]]) })
        run = []
      }
      for (let i = i0; i <= i1; i++) {
        if (run.length && dash(sm.s[run[0]]) !== dash(sm.s[i])) {
          run.push(i)
          flush()
        }
        run.push(i)
      }
      flush()
    }
    // Edge lines on motorways, their slip roads and bridges. Where another piece's asphalt (or the paved gap
    // beside a slip road) lies against or over an edge, the two are one surface with one line where they meet,
    // the road's (as painted: through lanes, then the line, then the slip lane): the slip road's edge line, and
    // either piece's where it would lie on the other, is left out there.
    // Only pieces that have them (see lined), and along a two-way road's outer kerbs only: its middle has the
    // centre line. Not across a side road's mouth either (another road's asphalt meeting the kerb at an angle).
    // A piece without them still has the solid line along the paved gap beside a slip road it edges: the two
    // lines either side of the chevrons there.
    const nearest = (o, p) => {
      let best = Infinity, j = 0
      o.sm.p.forEach((q, k) => { const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; if (d < best) { best = d; j = k } })
      return j
    }
    const across = (i, o, p) => { const t = o.sm.t[nearest(o, p)]; return Math.abs(t[0] * sm.t[i][0] + t[1] * sm.t[i][1]) < 0.94 }
    for (const sgn of h.twoWay && h.opposite ? [1] : [-1, 1]) {
      const kerb = (i) => (sgn < 0 ? h.left[i] : h.left[i] + h.W[i])
      const yields = (o) => lined(o) && !outranks(h, o)
      const gapAt = (p, at) => gapPaving.some((g) => g.slip === h && lined(g.main) && g.layer === lv && inRing(p, g.ring) && toEdge(at, g.edge) < GORE_SPLIT)
      const keep = lined(h)
        ? (i) => {
            const at = right(sm, i, kerb(i)), out = right(sm, i, kerb(i) + sgn * 0.6), inner = right(sm, i, kerb(i) - sgn * 0.35)
            if (gapAt(inner, at) || anyAt(inner, yields) || gapAt(out, at)) return false
            // The pieces just beyond the kerb, looked for once.
            const outside = othersAt(out)
            return !outside.some(yields) && !outside.some((o) => !lined(o) && across(i, o, out))
          }
        : (i) => {
            const at = right(sm, i, kerb(i))
            const gap = (p) => gapPaving.some((g) => g.layer === lv && (g.main === h || g.slip === h) && inRing(p, g.ring) && (g.main === h || toEdge(at, g.edge) >= GORE_SPLIT))
            // Not where mappers drew hatching or an island in the gap: its outline is the line there.
            return !stopped(sm.s[i]) && (gap(right(sm, i, kerb(i) + sgn * 0.3)) || gap(right(sm, i, kerb(i) + sgn * 0.6))) && ![0.6, 1.2, 2].some((d) => onArea(right(sm, i, kerb(i) + sgn * d), lv))
          }
      runs((i) => keep(i) && !onArea(right(sm, i, kerb(i) - sgn * 0.35), lv), (run) => feat('edge-line', line(run.map((i) => right(sm, i, kerb(i) - sgn * 0.35))), { layer: lv }))
    }
    // Two one-way pieces going opposite ways side by side with no ground between them (OSM's two carriageways
    // of one road drawn kerb to kerb): one solid line on the seam, drawn by one of the two (where each lies
    // against the other, the one first by id). Not between pieces with edge lines: theirs is the line there.
    if (!h.twoWay && !lined(h)) {
      const against = (i) => {
        const p = right(sm, i, h.left[i] - 0.3)
        return anyAt(p, (o) => {
          if (o.twoWay || lined(o)) return false
          const j = nearest(o, p), t = o.sm.t[j]
          if (t[0] * sm.t[i][0] + t[1] * sm.t[i][1] > -0.8) return false
          return !(o.seg.id < h.seg.id && inRing(right(o.sm, j, o.left[j] - 0.3), h.ring))
        })
      }
      runs((i) => !stopped(sm.s[i]) && against(i), (run) => feat('centre-line', line(run.map((i) => right(sm, i, h.left[i]))), { layer: lv, dash: 'solid' }))
    }
    // Turn arrows, placed above (arrowsAt): on this piece, in its own lanes.
    for (const { s, turns, slant, mergeOnly } of arrowsAt.get(h) ?? []) {
      const i = idxAt(sm, s)
      turns.forEach((dirs, k) => {
        const icon = arrowIcon(dirs.map((d) => slant[d] ?? d))
        if (!icon || (mergeOnly && !dirs.some((d) => /^merge_to_/.test(d)))) return
        const off = h.left[i] + (k + 0.5) * (h.W[i] / h.n)
        const [x, y] = right(sm, i, off)
        // bearing: degrees clockwise from north, as the map turns an icon.
        feat('arrow', { type: 'Point', coordinates: P.from([x, y]) }, { layer: lv, icon, bearing: Math.round(90 - (Math.atan2(sm.t[i][1], sm.t[i][0]) * 180) / Math.PI) })
      })
    }
    // Stop lines (placed above): where the piece meets lights (they are painted on Baltic roads), across the
    // carriageway, lanes known or not.
    // Square to the way the road comes in over its last 20 m (not to a bend starting under it).
    // One stop line to an approach: of two within 8 m (two crossings mapped side by side, each with its own), the
    // one before both.
    const stops = [...(h.stops ?? [])].sort((x, y) => x.s - y.s).filter((x, k, all) => !all.slice(0, k).some((y) => x.s - y.s < 8))
    for (const { s, from } of stops) {
      // (at the last sample not past it: the lane lines end there too)
      let i = idxAt(sm, s)
      if (i > 0 && sm.s[i] > s + 1e-6) i--
      const L = right(sm, i, h.left[i]), R = right(sm, i, h.left[i] + h.W[i]), m = [(L[0] + R[0]) / 2, (L[1] + R[1]) / 2]
      const d = sub(sm.p[i], from ?? sm.p[idxAt(sm, Math.max(0, s - 20))]), dl = len(d)
      const n = dl > 2 ? [d[1] / dl, -d[0] / dl] : [sm.t[i][1], -sm.t[i][0]], half = h.W[i] / 2
      feat('stop-line', line([[m[0] - n[0] * half, m[1] - n[1] * half], [m[0] + n[0] * half, m[1] + n[1] * half]]), { layer: lv })
    }
    // Zebras where a crossing is mapped on the way (drawn below, once the ground is known). One within a cut-back
    // is drawn where it is, on the junction's paving, as wide as the road's cut end (not where its node is all but
    // the junction's own).
    if (h.dir === 1 || !h.twoWay) {
      const ic0 = idxAt(sm, h.trim0), ic1 = idxAt(sm, sm.length - h.trim1)
      h.zebras.forEach((s, q) => {
        const node = h.zebraNodes[q], joint = s === 0 || s === sm.length
        if (!joint && (s < 3 || s > sm.length - 3)) return
        const i = idxAt(sm, s), ic = s < h.trim0 ? ic0 : s > sm.length - h.trim1 ? ic1 : i
        const a = h.twoWay ? -(h.opposite * h.w + h.centre) : h.left[ic]
        const b = h.left[ic] + h.W[ic]
        zebraSpecs.push({ sm, i, a, b, lv, cut: ic !== i, node })
      })
    }
  }

  // A piece between two junctions so close that both cut-backs ate it is not drawn. Where a junction has only two
  // other roads, it is still paved out to that piece's middle, as to a road's cut end there: else it is wrapped
  // round those two only, a lens that bulges out where the piece should be (a lobe either side, a notch between).
  // Not where it has more: wrapped round three or more, it already covers the place.
  const jAt = new Set(junctions.map((j) => j.node))
  const drawnSegs = new Set(halves.filter((h) => h.ring).map((h) => h.seg))
  const junctionRings = []
  const eaten = (h) => !drawnSegs.has(h.seg) && h.from !== h.to && jAt.has(h.from) && jAt.has(h.to)
  // Junctions, paved across: the corners of every road's cut end, wrapped.
  for (const j of junctions) {
    // Each road's cut end seen from the junction: which way it leaves, and its two kerb corners.
    const groups = new Map()
    let C = null
    const few = new Set(j.ends.filter((e) => e.h.ring).map((e) => e.h.seg)).size <= 2
    for (const { h, at } of j.ends) {
      if (!h.ring && !(few && eaten(h))) continue
      const { sm } = h
      const i = !h.ring ? idxAt(sm, sm.length / 2) : at ? idxAt(sm, sm.length - h.trim1) : idxAt(sm, h.trim0)
      C ??= at ? h.pts[h.pts.length - 1] : h.pts[0]
      const g = groups.get(h.seg) ?? { pts: [], d: [0, 0], ends: [] }
      g.pts.push(right(sm, i, h.left[i]), right(sm, i, h.left[i] + h.W[i]))
      g.ends.push({ h, at })
      g.d = [g.d[0] + (at ? -sm.t[i][0] : sm.t[i][0]), g.d[1] + (at ? -sm.t[i][1] : sm.t[i][1])]
      groups.set(h.seg, g)
    }
    if (!C || groups.size < 2) continue
    const arms = [...groups.values()].map((g) => {
      const l = Math.hypot(g.d[0], g.d[1]) || 1
      const d = [g.d[0] / l, g.d[1] / l], n = [-d[1], d[0]]
      const side = (p) => (p[0] - C[0]) * n[0] + (p[1] - C[1]) * n[1]
      const byside = [...g.pts].sort((p, q) => side(p) - side(q))
      // One way only, into the junction or out of it (+1 / -1); else 0.
      const way = g.ends.length === 1 && !g.ends[0].h.twoWay ? (g.ends[0].at ? 1 : -1) : 0
      return { d, right: byside[0], left: byside[byside.length - 1], cut: g.pts, ang: Math.atan2(d[1], d[0]), way }
    }).sort((a, b) => a.ang - b.ang)
    // Round the kerb from one road to the next, as a junction's corners are built.
    const ring = []
    arms.forEach((a, k) => {
      const b = arms[(k + 1) % arms.length]
      ring.push(a.right, a.left)
      const den = a.d[0] * b.d[1] - a.d[1] * b.d[0]
      // A corner is rounded only where the two kerbs, carried back toward the junction, meet behind both corners;
      // else (roads going straight on) the kerb runs straight from one to the other.
      let Q = [(a.left[0] + b.right[0]) / 2, (a.left[1] + b.right[1]) / 2], P0 = a.left, P1 = b.right, round = false
      if (Math.abs(den) > 0.15) {
        const w = sub(b.right, a.left)
        const t = (w[0] * b.d[1] - w[1] * b.d[0]) / den, u = (w[0] * a.d[1] - w[1] * a.d[0]) / den
        if (t < 1 && u < 1 && t > -40 && u > -40) { Q = [a.left[0] + a.d[0] * t, a.left[1] + a.d[1] * t]; round = true }
      }
      // A two-way road parting into its two carriageways at a narrow angle (one one-way road out of the junction,
      // the other into it, and only the two-way road across from them), their kerbs meeting far behind or not at
      // all: the median between them is not paved out to the farther one's cut end (a block of asphalt filling it).
      // Each kerb is carried back to the nearer cut end, and between them the kerb turns round the median's nose,
      // set back toward the junction by half the gap there. (Two roads both leaving, or both arriving, part or meet
      // over paving; a dual carriageway meeting a crossing road has the junction's paving between its halves.)
      const parting = (x, y) => {
        const c = arms.length === 3 && arms.find((z) => z !== x && z !== y)
        return c && c.way === 0 && x.way * y.way < 0 && x.d[0] * y.d[0] + x.d[1] * y.d[1] > 0.9 && c.d[0] * x.d[0] + c.d[1] * x.d[1] < -0.7
      }
      if (!round && parting(a, b)) {
        const depth = (p, d) => (p[0] - C[0]) * d[0] + (p[1] - C[1]) * d[1]
        const da = depth(a.left, a.d), db = depth(b.right, b.d), near = Math.max(0, Math.min(da, db))
        P0 = [a.left[0] - a.d[0] * (da - near), a.left[1] - a.d[1] * (da - near)]
        P1 = [b.right[0] - b.d[0] * (db - near), b.right[1] - b.d[1] * (db - near)]
        const gap = len(sub(P1, P0)), back = Math.min(near, gap / 2), m = [(a.d[0] + b.d[0]) / 2, (a.d[1] + b.d[1]) / 2]
        Q = [(P0[0] + P1[0]) / 2 - m[0] * back * 2, (P0[1] + P1[1]) / 2 - m[1] * back * 2]
        if (da - near > 0.5) ring.push(P0)
      }
      for (let s = 1; s < 8; s++) {
        const u = s / 8
        ring.push([(1 - u) ** 2 * P0[0] + 2 * (1 - u) * u * Q[0] + u * u * P1[0], (1 - u) ** 2 * P0[1] + 2 * (1 - u) * u * Q[1] + u * u * P1[1]])
      }
      if (P1 !== b.right) ring.push(P1)
    })
    feat('junction', poly(ring), { layer: 0 })
    junctionRings.push(ring)
    // Where a road's halves are cut back unevenly, the ring's straight edge across it leaves a sliver: paved too.
    for (const a of arms) if (a.cut.length > 2) feat('junction', poly(hull(a.cut)), { layer: 0 })
    // Dotted guides carrying the through lanes of a road straight across the junction to where it goes on:
    // the lanes going straight on (by turn:lanes; with none, every lane), the first of them joined to the far
    // road's first lane, only where the far road has just as many lanes, else none (a guide from a turn lane,
    // or one ending mid-lane, would cross the others).
    // Across a side road's mouth (see mouths): the road's own lane lines, dashed, and its centre line, once.
    const mouth = mouths.has(j.node), centred = new Set()
    for (const { a, b } of j.cont ?? []) {
      if (!a.known || !b.known || a.trim1 <= 0 || b.trim0 <= 0 || unmarked(a) || unmarked(b)) continue
      const ia = idxAt(a.sm, a.sm.length - a.trim1), ib = idxAt(b.sm, b.trim0)
      const dash = fastRoad(a) ? 'long' : 'short'
      // Only over the junction's paving, from one piece to the other on the ground.
      const paved = (q) => level(a) === 0 && level(b) === 0 && inRing([(q[0][0] + q[1][0]) / 2, (q[0][1] + q[1][1]) / 2], ring)
      // The through lanes of a (a lane with no arrow goes straight on), counted from the left; side by side or none.
      const thr = a.turns?.length === a.n ? a.turns.map((dirs, k) => (dirs.includes('through') || dirs.includes('none') ? k : -1)).filter((k) => k >= 0) : [...Array(a.n).keys()]
      const together = thr.length > 0 && thr[thr.length - 1] - thr[0] === thr.length - 1
      for (let k = 1; k < Math.min(a.n, b.n); k++) {
        const across = [right(a.sm, ia, a.left[ia] + k * a.w), right(b.sm, ib, b.left[ib] + k * b.w)]
        if (mouth && paved(across)) feat('lane-line', line(across), { layer: 0, dash })
        else if (mouth) feat('guide', line(across), { layer: 0 })
      }
      if (!mouth && together && thr.length === b.n) {
        for (let k = 1; k < b.n; k++) feat('guide', line([right(a.sm, ia, a.left[ia] + (thr[0] + k) * a.w), right(b.sm, ib, b.left[ib] + k * b.w)]), { layer: 0 })
      }
      const key = [a.seg.id, b.seg.id].sort().join('|')
      const centre = [right(a.sm, ia, 0), right(b.sm, ib, 0)]
      if (mouth && a.twoWay && a.opposite && b.opposite && !centred.has(key) && paved(centre) && !centreless(a)) {
        centred.add(key)
        feat('centre-line', line(centre), { layer: 0, dash })
      }
    }
  }

  // Gores: the wedge between a slip road and the main road, from where they part until they are 6 m
  // apart; none where mappers drew the islands or hatching there themselves.
  const areaBoxes = areas.map((w) => {
    const xs = w.xy.map((p) => p[0]), ys = w.xy.map((p) => p[1])
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  })
  for (const { ring, layer } of [...gapPaving, ...hatchPaving]) feat('junction', poly(ring), { layer })
  // The chevrons painted on the paved gap beside a slip road, between its two solid lines (see the edge lines):
  // a V every CHEVRON m where it is over a metre wide, its point up the road against the traffic and its arms
  // out to the two edges further on (A and B run from where the roads part, with the traffic, or from where
  // they meet, against it). None on hatching or an island mappers drew there (theirs is the paint). Where two
  // carriageways of two lanes or more part or come together with every lane carrying on (no slip road's lane
  // leaving or joining), the strip between them is a kerbed median (lamp posts, a barrier) once past the nose:
  // chevrons on its first 20 m only.
  const mapped = areas.map((w) => w.xy)
  for (const { main, slip, A, B, kind, layer, ring } of DRAW_CHEVRONS ? gapPaving : []) {
    const down = kind === 'diverge' ? 1 : -1
    const g = gores.find((g) => g.main === main && g.slip === slip), o = g?.from ?? g?.to
    const median = main.n >= 2 && slip.n >= 2 && o && o.n >= main.n + slip.n
    let first = null
    for (let k = 0; k < A.length; k += CHEVRON / STEP) {
      const gap = len(sub(A[k], B[k]))
      if (median && first != null && (k - first) * STEP >= 20) break
      if (gap < 1.5) continue
      const j = k + down * Math.max(1, Math.round(gap / 2 / STEP))
      if (j < 0 || j >= A.length || len(sub(A[j], B[j])) < 1.5) continue
      const M = [(A[k][0] + B[k][0]) / 2, (A[k][1] + B[k][1]) / 2]
      // Only where the two edges are across from each other (a V, not a stroke along the road).
      const on = sub([(A[j][0] + B[j][0]) / 2, (A[j][1] + B[j][1]) / 2], M), ab = sub(B[j], A[j])
      if (Math.abs(on[0] * ab[0] + on[1] * ab[1]) > 0.5 * len(on) * len(ab)) continue
      if (mapped.some((r) => inRing(M, r) || inRing(A[j], r) || inRing(B[j], r))) continue
      // All of it on the gap (not out over its rounded end, nor where another road or a junction crosses it).
      const ins = [M, ...[0.15, 0.5, 0.85].map((u) => [A[j][0] + ab[0] * u, A[j][1] + ab[1] * u]), [(A[j][0] + M[0]) / 2, (A[j][1] + M[1]) / 2], [(B[j][0] + M[0]) / 2, (B[j][1] + M[1]) / 2]]
      const road = (p) => (cells.get(cellKey(p[0], p[1])) ?? []).some((o) => o.seg !== main.seg && o.seg !== slip.seg && level(o) === layer && p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3] && inRing(p, o.ring))
      if (ins.some((p) => !inRing(p, ring) || road(p) || (layer === 0 && junctionRings.some((r) => inRing(p, r))))) continue
      first ??= k
      feat('chevron', line([A[j], M, B[j]]), { layer })
    }
  }

  for (const g of DRAW_GORES ? gores : []) {
    const { main, slip, side, kind } = g
    const mi = (s) => idxAt(main.sm, kind === 'diverge' ? s : main.sm.length - s)
    const si = (s) => idxAt(slip.sm, kind === 'diverge' ? s : slip.sm.length - s)
    // The island lies between the two roads' lanes: its edges are their edges, each road with its own lanes.
    const mEdge = (s) => { const i = mi(s); return right(main.sm, i, side > 0 ? main.left[i] + main.W[i] : main.left[i]) }
    const sEdge = (s) => { const i = si(s); return right(slip.sm, i, side > 0 ? slip.left[i] : slip.left[i] + slip.W[i]) }
    // How far it reaches: to where the two are 10 m apart (as the chevrons go on the photos). Past there the
    // ground is grass, the island (painted on the asphalt) ends, and each road's own edge goes on.
    const A = [], B = []
    for (let s = 0; s < Math.min(main.sm.length, 220); s += STEP) {
      if (len(sub(mEdge(s), sEdge(Math.min(s, slip.sm.length)))) > 10 && A.length > 3) break
      A.push(mEdge(s))
    }
    for (let s = 0; s < Math.min(slip.sm.length, 220); s += STEP) {
      if (len(sub(sEdge(s), mEdge(Math.min(s, main.sm.length)))) > 10 && B.length > 3) break
      B.push(sEdge(s))
    }
    if (A.length < 4 || B.length < 4) continue
    // With the photo to hand, each edge of the island goes onto the white line painted there; and the island
    // is looked for up the road they part from too (or down the one they make), its point often being before
    // OSM's fork (or past its join), both edges starting on the line between the two roads' lanes there.
    let before = 0
    if (opts.paint) {
      const c = g.from ?? g.to
      if (c?.ring) {
        const at = (i) => right(c.sm, i, side > 0 ? c.left[i] + g.nm * c.w : c.left[i] + c.W[i] - g.nm * c.w)
        for (let d = STEP; d < 30 && d < c.sm.length; d += STEP) {
          const p = at(idxAt(c.sm, g.from ? c.sm.length - d : d))
          A.unshift(p)
          B.unshift(p)
          before++
        }
      }
      snapToPaint(A, opts.paint, P, B)
      snapToPaint(B, opts.paint, P, A)
    }
    // Where the lanes still run side by side (under 1.5 m apart; before the fork or past the join on the
    // photo, 2.5 m: a lane line and a solid one), only a solid line keeps them apart; the island's point is
    // where they draw apart for good (looked for only up to where it is first 2 m wide).
    const pair = Math.min(A.length, B.length)
    let tipAt = 0
    const wideAt = A.slice(0, pair).findIndex((a, k) => k >= before && len(sub(a, B[k])) >= 2)
    for (let k = 0; k < (wideAt < 0 ? pair : wideAt); k++) if (len(sub(A[k], B[k])) < (k < before && opts.paint ? 2.5 : 1.5)) tipAt = k
    if (pair - tipAt < 4) continue
    if (tipAt > 0) {
      const mids = A.slice(0, tipAt + 1).map((a, k) => [(a[0] + B[k][0]) / 2, (a[1] + B[k][1]) / 2])
      feat('lane-line', line(mids), { layer: 0, dash: 'solid' })
      A.splice(0, tipAt)
      B.splice(0, tipAt)
    }
    const n = Math.min(A.length, B.length)
    // An island only widens from its point (no waist in it, the two edges never crossing): measured across
    // the road, signed, where it would come in again it keeps the width it had, each side giving half.
    const across = A.slice(0, n).map((_, k) => {
      const p = A[Math.max(0, k - 1)], q = A[Math.min(n - 1, k + 1)], d = sub(q, p), l = len(d) || 1
      return [-d[1] / l, d[0] / l]
    })
    const towards = Math.sign(across.reduce((v, c, k) => v + (B[k][0] - A[k][0]) * c[0] + (B[k][1] - A[k][1]) * c[1], 0)) || 1
    for (let k = 1, wMax = 0; k < n; k++) {
      const d = [across[k][0] * towards, across[k][1] * towards]
      const w = (B[k][0] - A[k][0]) * d[0] + (B[k][1] - A[k][1]) * d[1]
      if (w < wMax) {
        const push = (wMax - w) / 2
        A[k] = [A[k][0] - d[0] * push, A[k][1] - d[1] * push]
        B[k] = [B[k][0] + d[0] * push, B[k][1] + d[1] * push]
      } else wMax = w
    }
    // Its point: where the two edges meet, a little short of the first pair, so it is sharp.
    const tip = [(A[0][0] + B[0][0]) / 2, (A[0][1] + B[0][1]) / 2]
    const ahead = sub(tip, [(A[2][0] + B[2][0]) / 2, (A[2][1] + B[2][1]) / 2]), al = len(ahead) || 1
    const point = [tip[0] + (ahead[0] / al) * len(sub(A[0], B[0])) * 1.5, tip[1] + (ahead[1] / al) * len(sub(A[0], B[0])) * 1.5]
    A.unshift(point)
    B.unshift(point)
    // Before the point (with the traffic where roads part, after it where they meet) a short solid line.
    if (tipAt === 0) feat('lane-line', line([point, [point[0] + (ahead[0] / al) * 15, point[1] + (ahead[1] / al) * 15]]), { layer: 0, dash: 'solid' })
    const pts = [...A, ...B]
    const box = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))]
    // Where mappers drew the hatching or island here, theirs is the shape: the wedge is only paved, so no gap shows round theirs.
    const paved = areaBoxes.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])
    if (!paved) {
      // Its two edges, solid lines from the point to where each ends; open beyond (no line across).
      feat('lane-line', line(A), { layer: 0, dash: 'solid' })
      feat('lane-line', line(B), { layer: 0, dash: 'solid' })
      // Chevrons: a V every few metres, its point up the road against the traffic, its arms out to the two
      // edges further on (A and B run from the point: with the traffic where roads part, against it where they meet).
      const down = kind === 'diverge' ? 1 : -1
      const m = Math.min(A.length, B.length)
      for (let k = 0; k < m; k += CHEVRON / STEP) {
        const gap = len(sub(A[k], B[k]))
        if (gap < 0.8) continue
        const j = k + down * Math.max(1, Math.round(gap / 2 / STEP))
        if (j < 0 || j >= m) continue
        const M = [(A[k][0] + B[k][0]) / 2, (A[k][1] + B[k][1]) / 2]
        const inset = (P, Q) => { const d = sub(Q, P), l = len(d) || 1; return [P[0] + (d[0] / l) * 0.3, P[1] + (d[1] / l) * 0.3] }
        feat('chevron', line([inset(A[j], B[j]), M, inset(B[j], A[j])]), { layer: 0 })
      }
    }
    // The island: from its point along one edge to its end, across, and back along the other.
    feat('gore', poly([...A, ...[...B].reverse()]), { layer: 0, side, how: kind, paved, open: !paved, edge: A.length })
  }

  // The islands and hatched areas mappers drew.
  for (const w of ways) {
    const t = w.tags
    const isl = t['area:highway'] === 'traffic_island' || t.traffic_calming === 'island'
    const hatch = t['area:highway'] === 'prohibited'
    if ((!isl && !hatch) || w.nodes[0] !== w.nodes[w.nodes.length - 1]) continue
    feat(hatch ? 'hatch' : 'island', { type: 'Polygon', coordinates: [w.coords] }, { grass: t.surface === 'grass' || t.landuse === 'grass' })
  }
  // The ground the zebras and stop lines go on, now all is drawn: the asphalt (carriageways, junction paving,
  // gores) by level, and the islands and hatching mappers drew on it (theirs is the paint there).
  // (Only round where they are wanted: the zebras and the stop lines.)
  const groundCells = new Map(), GC = 10
  const groundKey = (x, y) => (Math.floor(x / GC) + 32768) * 65536 + Math.floor(y / GC) + 32768
  const wanted = new Set()
  const want = ([x, y], r) => {
    for (let gx = Math.floor((x - r) / GC); gx <= Math.floor((x + r) / GC); gx++) for (let gy = Math.floor((y - r) / GC); gy <= Math.floor((y + r) / GC); gy++) wanted.add(groundKey(gx * GC, gy * GC))
  }
  for (const z of zebraSpecs) want(z.sm.p[z.i], Math.max(Math.abs(z.a), Math.abs(z.b)) + ZEBRA + 1)
  for (const f of F) {
    if (f.properties.kind !== 'stop-line') continue
    const [A, B] = f.geometry.coordinates.map(P.to)
    want([(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], len(sub(B, A)) / 2 + 1)
  }
  const lay = (g) => {
    for (let x = Math.floor(g.box[0] / GC); x <= Math.floor(g.box[2] / GC); x++) {
      for (let y = Math.floor(g.box[1] / GC); y <= Math.floor(g.box[3] / GC); y++) {
        const k = groundKey(x * GC, y * GC)
        if (!wanted.has(k)) continue
        if (!groundCells.has(k)) groundCells.set(k, [])
        groundCells.get(k).push(g)
      }
    }
  }
  if (wanted.size) {
    // The carriageways as the pieces have them; the rest as drawn.
    for (const h of halves) if (h.ring) lay({ ring: h.ring, box: h.box, top: false, layer: level(h) })
    for (const f of F) {
      const { kind, layer = 0 } = f.properties
      const top = kind === 'island' || kind === 'hatch'
      if (!top && kind !== 'junction' && kind !== 'gore') continue
      const ring = f.geometry.coordinates[0].map(P.to), xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1])
      lay({ ring, top, layer: top ? 0 : layer, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] })
    }
  }
  // Whether a point is on the asphalt of a level (or within 15 cm of it: across the seam where two pieces meet),
  // and not on an island or hatching.
  const groundAt = (p, layer, top) =>
    (groundCells.get(groundKey(p[0], p[1])) ?? []).some((g) => g.layer === layer && g.top === top && p[0] >= g.box[0] && p[0] <= g.box[2] && p[1] >= g.box[1] && p[1] <= g.box[3] && inRing(p, g.ring))
  const onGround = (p, layer) =>
    !(layer === 0 && groundAt(p, 0, true)) && [[0, 0], [0.15, 0], [-0.15, 0], [0, 0.15], [0, -0.15]].some(([dx, dy]) => groundAt([p[0] + dx, p[1] + dy], layer, false))
  // The zebras, one to a crossing. Where pieces meet at a crossing's node (a way going on into the next, a road
  // parting or joining there), the one of the piece widest there, across all of it; those on a road's own
  // carriageway before those within a cut-back, the wider first. Straight (a bend or a fork under it does not
  // bend its stripes): 0.5 m stripes along the road, 0.5 m apart, 4 m long, only those wholly on the asphalt (none
  // on an island or hatching). One that would lie a third or more on a zebra already drawn (the same crossing
  // mapped on two ways side by side), or touch one ahead or behind it on the road (the same crossing mapped twice,
  // a few metres apart), is left out; of the rest, the stripes that would touch one (come within 1 m of its ends,
  // or 0.5 m of its side: two zebras side by side keep a stripe's gap between them).
  const oneEach = new Map()
  for (const z of zebraSpecs) {
    const o = oneEach.get(z.node)
    if (!o || (o.cut && !z.cut) || (o.cut === z.cut && z.b - z.a > o.b - o.a)) oneEach.set(z.node, z)
  }
  for (const { sm, i, a, b, lv, node } of [...oneEach.values()].sort((x, y) => Number(x.cut) - Number(y.cut) || y.b - y.a - (x.b - x.a))) {
    // Square to the road's heading over the samples either side (at a vertex, between its two segments' headings).
    const d = sub(sm.p[Math.min(sm.p.length - 1, i + 1)], sm.p[Math.max(0, i - 1)]), dl = len(d)
    const t = dl > 0.5 ? [d[0] / dl, d[1] / dl] : sm.t[i], n = [t[1], -t[0]], p0 = sm.p[i]
    const at = (o, u) => [p0[0] + n[0] * o + t[0] * u, p0[1] + n[1] * o + t[1] * u]
    const along = (p, r) => (p[0] - r.c[0]) * r.t[0] + (p[1] - r.c[1]) * r.t[1]
    const hits = new Set(), reach = Math.max(Math.abs(a), Math.abs(b)) + 2 * ZEBRA + 2
    const near = zebraRects.filter((r) => Math.abs(r.c[0] - p0[0]) < reach + r.half && Math.abs(r.c[1] - p0[1]) < reach + r.half)
    const onZebra = (p) => {
      const rs = near.filter((r) => r.layer === lv && Math.abs(along(p, r)) < ZEBRA + 1 && Math.abs((p[0] - r.c[0]) * r.t[1] - (p[1] - r.c[1]) * r.t[0]) < r.half + 0.5)
      for (const r of rs) hits.add(r)
      return rs.length > 0
    }
    const stripes = []
    let all = 0, under = 0
    for (let o = a + 0.25; o + 0.5 <= b - 0.25; o += 1) {
      all++
      const mid = [-ZEBRA + 0.25, 0, ZEBRA - 0.25].map((u) => at(o + 0.25, u))
      if ([...mid, at(o, -ZEBRA), at(o, ZEBRA), at(o + 0.5, -ZEBRA), at(o + 0.5, ZEBRA)].filter(onZebra).length) under++
      else if (mid.every((p) => onGround(p, lv))) stripes.push(o)
    }
    // (one it would touch further along the road than beside it is the same crossing, mapped twice: not side by side)
    const c = at((a + b) / 2, 0)
    if (under * 3 >= all || stripes.length < 2 || [...hits].some((r) => Math.abs(along(c, r)) > ZEBRA)) continue
    for (const o of stripes) feat('zebra', poly([at(o, -ZEBRA), at(o + 0.5, -ZEBRA), at(o + 0.5, ZEBRA), at(o, ZEBRA)]), { layer: lv })
    const lo = stripes[0], hi = stripes[stripes.length - 1] + 0.5
    zebraRects.push({ c: at((lo + hi) / 2, 0), t, hu: ZEBRA + 0.5, hv: (hi - lo) / 2 + 0.5, half: (hi - lo) / 2, layer: lv, node })
  }
  // A stop line only across the asphalt: not over an island or hatching mapped across its end, nor past a kerb
  // where its piece is wider than the road there (a funnel where lanes join): the longest run of it on the
  // asphalt, none if that is under 2 m.
  for (let f = F.length - 1; f >= 0; f--) {
    if (F[f].properties.kind !== 'stop-line') continue
    const [A, B] = F[f].geometry.coordinates.map(P.to), L = len(sub(B, A)), lv = F[f].properties.layer ?? 0
    if (L < 0.5) {
      F.splice(f, 1)
      continue
    }
    const steps = Math.max(2, Math.ceil(L / 0.25)), pt = (q) => [A[0] + (B[0] - A[0]) * q, A[1] + (B[1] - A[1]) * q]
    let best = null, run = null
    for (let k = 1; k < steps; k++) {
      if (!onGround(pt(k / steps), lv)) {
        run = null
        continue
      }
      run = run ? [run[0], k] : [k, k]
      if (!best || run[1] - run[0] > best[1] - best[0]) best = run
    }
    // (its ends may stand a little past a slanting kerb: kept as it is)
    const slack = Math.ceil((0.5 / L) * steps)
    if (best && best[0] <= slack && best[1] >= steps - slack) continue
    if (!best || ((best[1] - best[0] + 1) / steps) * L < 2) F.splice(f, 1)
    else F[f] = { ...F[f], geometry: line([pt((best[0] - 0.5) / steps), pt((best[1] + 0.5) / steps)]) }
  }
  // No line runs over a zebra: lane, centre and guide lines are cut 2.5 m either side of each one's middle.
  if (zebraRects.length) {
    // The parts of a segment a..b inside a zebra's box (Liang-Barsky in the box's own frame), 0..1 along it.
    const clip = (a, b, r) => {
      const n = [-r.t[1], r.t[0]], d = sub(b, a), q = sub(a, r.c)
      let t0 = 0, t1 = 1
      for (const [u, du, h] of [[q[0] * r.t[0] + q[1] * r.t[1], d[0] * r.t[0] + d[1] * r.t[1], r.hu], [q[0] * n[0] + q[1] * n[1], d[0] * n[0] + d[1] * n[1], r.hv]]) {
        if (Math.abs(du) < 1e-9) {
          if (Math.abs(u) > h) return null
          continue
        }
        let lo = (-h - u) / du, hi = (h - u) / du
        if (lo > hi) [lo, hi] = [hi, lo]
        t0 = Math.max(t0, lo)
        t1 = Math.min(t1, hi)
        if (t0 >= t1) return null
      }
      return [t0, t1]
    }
    for (let f = F.length - 1; f >= 0; f--) {
      const { kind, layer = 0 } = F[f].properties
      if (kind !== 'lane-line' && kind !== 'centre-line' && kind !== 'guide') continue
      const pts = F[f].geometry.coordinates.map(P.to)
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
      const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
      const rs = zebraRects.filter((r) => r.layer === layer && r.c[0] > box[0] - r.hv - 3 && r.c[0] < box[2] + r.hv + 3 && r.c[1] > box[1] - r.hv - 3 && r.c[1] < box[3] + r.hv + 3)
      if (!rs.length) continue
      const runs = []
      let run = [pts[0]], cut = false
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1], b = pts[k], at = (t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
        const out = rs.map((r) => clip(a, b, r)).filter(Boolean).sort((x, y) => x[0] - y[0])
        let t = 0
        for (const [t0, t1] of out) {
          if (t1 <= t) continue
          cut = true
          if (t0 > t) run.push(at(t0))
          if (run.length > 1) runs.push(run)
          run = [at(t1)]
          t = t1
        }
        if (t < 1) run.push(b)
      }
      if (run.length > 1) runs.push(run)
      if (!cut) continue
      const kept = runs.filter((r) => r.length > 1 && r.slice(1).reduce((s, p, k) => s + len(sub(p, r[k])), 0) > 0.5)
      F.splice(f, 1, ...kept.map((r) => ({ ...F[f], geometry: { type: 'LineString', coordinates: r.map(P.from) } })))
    }
  }
  const fc = { type: 'FeatureCollection', features: F }
  // What the photo was found to say, for scripts/roads/photo-fit.ts to keep.
  if (opts.paint) fc.fits = fits
  // On request (the bench): the lanes that come from nowhere or lead nowhere, where.
  if (opts.laneGraph) {
    // Where the drawing breaks: the kerbs of one piece and the next (or of a road and the pieces it parts
    // into or joins from) more than 0.6 m apart where they meet; a piece's width jumping by over 1 m in 2 m.
    const edge = (h, i, which) => right(h.sm, i, which === 'L' ? h.left[i] : h.left[i] + h.W[i])
    const last = (h) => h.sm.p.length - 1
    const steps = []
    // only roads whose lanes are known, and not yards: a plain street meeting another class is as wide as its class
    const counted = (h) => h.known && !/^(service|living_street|track|pedestrian)$/.test(h.tags.highway)
    const step = (p, q, what, ...hs) => { const d = len(sub(p, q)); if (d > 0.6 && hs.every(counted)) steps.push({ what: `${what} (${hs.map((h) => h.tags.highway).join('/')})`, d: Math.round(d * 10) / 10, at: P.from(p) }) }
    for (const { a, b } of conts) {
      if (!a.left || !b.left || a.trim1 > 0 || b.trim0 > 0) continue
      step(edge(a, last(a), 'L'), edge(b, 0, 'L'), `left kerb steps between ${a.seg.id} and ${b.seg.id}`, a, b)
      step(edge(a, last(a), 'R'), edge(b, 0, 'R'), `right kerb steps between ${a.seg.id} and ${b.seg.id}`, a, b)
    }
    for (const g of gores) {
      const { main: m, slip: r, side } = g
      if (g.kind === 'diverge' && g.from?.left && m.left && r.left) {
        const a = g.from
        step(edge(a, last(a), side > 0 ? 'L' : 'R'), edge(m, 0, side > 0 ? 'L' : 'R'), `main road's kerb steps where ${r.seg.id} leaves ${a.seg.id}`, a, m)
        // (a slip road with no lane of its own starts beside the road, a lane out: no step there)
        if (g.nm < a.n) step(edge(a, last(a), side > 0 ? 'R' : 'L'), edge(r, 0, side > 0 ? 'R' : 'L'), `slip road's kerb steps where ${r.seg.id} leaves ${a.seg.id}`, a, r)
      } else if (g.kind === 'merge' && g.to?.left && m.left && r.left) {
        const b = g.to
        step(edge(m, last(m), side > 0 ? 'L' : 'R'), edge(b, 0, side > 0 ? 'L' : 'R'), `main road's kerb steps where ${r.seg.id} joins ${b.seg.id}`, m, b)
        if (g.nm < b.n) step(edge(r, last(r), side > 0 ? 'R' : 'L'), edge(b, 0, side > 0 ? 'R' : 'L'), `slip road's kerb steps where ${r.seg.id} joins ${b.seg.id}`, r, b)
      }
    }
    for (const h of halves) {
      if (!h.W || !counted(h)) continue
      for (let i = 1; i < h.W.length; i++) {
        if (Math.abs(h.W[i] - h.W[i - 1]) > 1) { steps.push({ what: `width jumps ${h.W[i - 1].toFixed(1)} to ${h.W[i].toFixed(1)} m on ${h.seg.id}`, d: Math.abs(h.W[i] - h.W[i - 1]), at: P.from(h.sm.p[i]) }); break }
      }
    }
    fc.steps = steps
    const id = (h) => `${h.seg.id}:${h.dir}`
    fc.laneGraph = {
      // every lane's middle, and which lanes each leads into
      lanes: Object.fromEntries(halves.filter((h) => h.left).map((h) => [id(h), Array.from({ length: h.n }, (_, k) => h.sm.p.map((_, i) => P.from(right(h.sm, i, h.left[i] + (k + 0.5) * (h.W[i] / h.n)))).filter((_, i, all) => i % 3 === 0 || i === all.length - 1))])),
      edges: graph.links.map(([x, i, y, j, kind]) => [id(x), i, id(y), j, kind]),
      links: graph.links.length,
      broken: graph.broken.map(({ h, k, what }) => ({ what, way: h.seg.id, lane: k, of: h.n, highway: h.tags.highway, at: P.from(what === 'leads nowhere' ? h.pts[h.pts.length - 1] : h.pts[0]) })),
    }
  }
  return fc
}

/**
 * Moves a carriageway's outer edges to the islands and hatched areas drawn beside it: from each
 * point of its line, across to either side, the nearest edge of such an area within reach (a few
 * metres past where its lanes put the edge, or inside it) becomes the edge there. The shared middle
 * of a two-way road stays. Smoothed, so an edge follows an island's kerb without stepping.
 */
function fitToAreas(halves, rings) {
  if (!rings.length) return
  const GRID = 30
  const cells = new Map()
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i++) {
      const a = ring[i], b = ring[i + 1]
      for (let gx = Math.floor(Math.min(a[0], b[0]) / GRID); gx <= Math.floor(Math.max(a[0], b[0]) / GRID); gx++) {
        for (let gy = Math.floor(Math.min(a[1], b[1]) / GRID); gy <= Math.floor(Math.max(a[1], b[1]) / GRID); gy++) {
          const k = `${gx},${gy}`
          if (!cells.has(k)) cells.set(k, [])
          cells.get(k).push([a, b])
        }
      }
    }
  }
  /** How far along the ray from p in direction d the nearest area edge is, up to `max`; null if none. */
  const hit = (p, d, max) => {
    let best = null
    const seen = new Set()
    for (let t = 0; t <= max + GRID; t += GRID / 2) {
      const k = `${Math.floor((p[0] + d[0] * Math.min(t, max)) / GRID)},${Math.floor((p[1] + d[1] * Math.min(t, max)) / GRID)}`
      if (seen.has(k)) continue
      seen.add(k)
      for (const [a, b] of cells.get(k) ?? []) {
        const e = sub(b, a), den = d[0] * e[1] - d[1] * e[0]
        if (Math.abs(den) < 1e-9) continue
        const w = sub(a, p)
        const s = (w[0] * e[1] - w[1] * e[0]) / den
        const u = (w[0] * d[1] - w[1] * d[0]) / den
        if (s > 0.2 && s <= max && u >= 0 && u <= 1 && (best === null || s < best)) best = s
      }
    }
    return best
  }
  // Every carriageway as its lanes lay it, before any is fitted: an edge is not moved out across another one
  // running beside it (a slip road beside its road) to an island beyond it, only up to it.
  const lv = (h) => `${h.tags.bridge ?? 'no'}|${h.tags.tunnel ?? 'no'}|${h.tags.layer ?? 0}`
  const laid = []
  for (const h of halves) {
    const i0 = idxAt(h.sm, h.trim0), i1 = idxAt(h.sm, h.sm.length - h.trim1)
    if (i1 - i0 < 1) continue
    const ring = [...polyline(h.sm, i0, i1, (i) => h.left[i]), ...polyline(h.sm, i0, i1, (i) => h.left[i] + h.W[i]).reverse()]
    const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1])
    laid.push({ h, lv: lv(h), ring, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] })
  }
  // (those whose ground is within reach of a piece's edges, 4 m out: the rest are never in the way)
  let near = laid
  // (Only one running along it there: a road crossing the gap, a crossover through the median, is not in the way.)
  const along = (o, p, t) => {
    let best = Infinity, k = 0
    for (let i = 0; i < o.sm.p.length; i++) { const d = len(sub(p, o.sm.p[i])); if (d < best) { best = d; k = i } }
    return Math.abs(o.sm.t[k][0] * t[0] + o.sm.t[k][1] * t[1]) > 0.9
  }
  const onOther = (h, p, t) => near.find((o) => p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3] && inRing(p, o.ring) && along(o.h, p, t))
  // How far out from the edge (`from` m out along d) toward the area (`to` m) the ground is clear of other
  // carriageways: the edge goes out to the area, or only up to the one in between, touching it.
  // (`by`: the one in the way, if any)
  let by = null
  const clearTo = (h, p, d, from, to, t) => {
    by = null
    for (let s = from + 0.3; s < to - 0.2; s += 0.5) if ((by = onOther(h, [p[0] + d[0] * s, p[1] + d[1] * s], t))) return s - 0.3
    return to
  }
  const meets = (h, o) => h.from === o.from || h.from === o.to || h.to === o.from || h.to === o.to
  for (const h of halves) {
    const { sm } = h
    const n = sm.p.length
    const L = [...h.left], R = h.left.map((l, i) => l + h.W[i])
    {
      const lvh = lv(h), reach = Math.max(...R.map(Math.abs), ...L.map(Math.abs)) + 5
      const xs = sm.p.map((p) => p[0]), ys = sm.p.map((p) => p[1])
      const x0 = Math.min(...xs) - reach, x1 = Math.max(...xs) + reach, y0 = Math.min(...ys) - reach, y1 = Math.max(...ys) + reach
      near = laid.filter((o) => o.h.seg !== h.seg && o.lv === lvh && o.box[0] <= x1 && o.box[2] >= x0 && o.box[1] <= y1 && o.box[3] >= y0)
    }
    const fitL = new Array(n).fill(null), fitR = new Array(n).fill(null), freeL = new Array(n).fill(null), freeR = new Array(n).fill(null)
    const byL = new Array(n).fill(null), byR = new Array(n).fill(null)
    for (let i = 0; i < n; i++) {
      const t = sm.t[i], rightDir = [t[1], -t[0]], leftDir = [-t[1], t[0]]
      // The right edge, out to 4 m past it (or up to another carriageway in between); inside, not past the lanes' middle.
      if (R[i] > 0) {
        const d = hit(sm.p[i], rightDir, R[i] + 4)
        if (d !== null && d > Math.max(R[i] - h.w * 0.9, 1.5)) freeR[i] = d
        const e = d !== null && d > R[i] ? clearTo(h, sm.p[i], rightDir, R[i], d, t) : d
        byR[i] = d !== null && d > R[i] ? by : null
        if (e !== null && e > Math.max(R[i] - h.w * 0.9, 1.5) && (d <= R[i] || e > R[i] + 0.1)) fitR[i] = e
      }
      if (!h.twoWay && L[i] < 0) {
        const d = hit(sm.p[i], leftDir, -L[i] + 4)
        if (d !== null && d > Math.max(-L[i] - h.w * 0.9, 1.5)) freeL[i] = -d
        const e = d !== null && d > -L[i] ? clearTo(h, sm.p[i], leftDir, -L[i], d, t) : d
        byL[i] = d !== null && d > -L[i] ? by : null
        if (e !== null && e > Math.max(-L[i] - h.w * 0.9, 1.5) && (d <= -L[i] || e > -L[i] + 0.1)) fitL[i] = -e
      }
    }
    // Smoothed over 5 samples (10 m) of those that found an area; elsewhere as the lanes say. The window is
    // centred and shrinks toward an end, so the end sample is its own fit: the piece it meets there (going on, or
    // the road a slip road parts from) has the same point and line there, and the same fit, so the kerbs meet.
    const smooth5 = (fit, base) => base.map((v, i) => {
      let sum = 0, k = 0
      const r = Math.min(2, i, n - 1 - i)
      for (let j = i - r; j <= i + r; j++) {
        if (fit[j] === null) continue
        sum += fit[j]
        k++
      }
      return fit[i] !== null && k ? sum / k : v
    })
    // Eased in and out: an edge leaves its lanes' line, or goes from one area's kerb to another's, by at
    // most EASE m per m along the road, so where an area begins, ends or goes out of reach the kerb turns
    // instead of stepping; and at an end of the piece where no area was found it is back on its lanes' line,
    // where the next piece meets it.
    const ease = (fit, base) => {
      const E = smooth5(fit, base)
      const up = E.map((v, i) => Math.max(v - base[i], 0)), dn = E.map((v, i) => Math.min(v - base[i], 0))
      for (let i = 1; i < n; i++) { const g = EASE * (sm.s[i] - sm.s[i - 1]); up[i] = Math.max(up[i], up[i - 1] - g); dn[i] = Math.min(dn[i], dn[i - 1] + g) }
      for (let i = n - 2; i >= 0; i--) { const g = EASE * (sm.s[i + 1] - sm.s[i]); up[i] = Math.max(up[i], up[i + 1] - g); dn[i] = Math.min(dn[i], dn[i + 1] + g) }
      const cap = (i) => Math.min(fit[0] === null ? EASE * sm.s[i] : Infinity, fit[n - 1] === null ? EASE * (sm.s[n - 1] - sm.s[i]) : Infinity)
      return base.map((v, i) => v + Math.min(up[i], cap(i)) + Math.max(dn[i], -cap(i)))
    }
    // One in the way at a sample or two only, and meeting this piece at a node (a road parting from it or joining
    // it at a slant, a ring's exit), does not run beside it: there the edge goes on out to the area.
    for (const [fit, free, by] of [[fitL, freeL, byL], [fitR, freeR, byR]]) {
      for (let i = 0; i < n; ) {
        let j = i
        while (j < n && fit[j] !== free[j]) j++
        let short = j - i < 3 && i > 0 && j < n
        for (let k = i; k < j && short; k++) short = !!by[k] && meets(h, by[k].h)
        if (short) for (let k = i; k < j; k++) fit[k] = free[k]
        i = Math.max(j, i + 1)
      }
    }
    const L2 = ease(fitL, L), R2 = ease(fitR, R)
    h.left = L2
    h.W = R2.map((r, i) => Math.max(r - L2[i], 1))
  }
}

/** The arrow a lane's turn:lanes value paints, by name: arrow-left+through, arrow-right… */
const TURN_NAMES = { left: 'left', sharp_left: 'left', slight_left: 'slight_left', through: 'through', right: 'right', sharp_right: 'right', slight_right: 'slight_right', reverse: 'reverse', merge_to_left: 'slight_left', merge_to_right: 'slight_right' }
export function arrowIcon(dirs) {
  // A lane marked none (or with no turn paint knows) has no arrow.
  // A lane marked to merge that also turns off (merge_to_left;right) shows the turn alone, not a merge beside it.
  const turns = dirs.some((d) => TURN_NAMES[d] && !/^(through|merge_to_\w+)$/.test(d))
  const names = new Set(dirs.filter((d) => !(turns && /^merge_to_/.test(d))).map((d) => TURN_NAMES[d]).filter(Boolean))
  // A lane going right and slightly right (or left) has the one arrow, the turn.
  for (const side of ['left', 'right']) if (names.has(side)) names.delete(`slight_${side}`)
  return names.size ? `arrow-${[...names].sort().join('+')}` : null
}

// A long ring's edges kept by the BAND m of y they span, so a point is tried only against the edges level with it
// (the same test, edge by edge, as across the whole ring). Rings are not changed once built.
const BAND = 4
const bands = new WeakMap()
function bandsOf(ring) {
  let b = bands.get(ring)
  if (b) return b
  b = new Map()
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    for (let k = Math.floor(Math.min(yi, yj) / BAND); k <= Math.floor(Math.max(yi, yj) / BAND); k++) {
      if (!b.has(k)) b.set(k, [])
      b.get(k).push(xi, yi, xj, yj)
    }
  }
  bands.set(ring, b)
  return b
}

function inRing([x, y], ring) {
  let inside = false
  if (ring.length >= 32) {
    const e = bandsOf(ring).get(Math.floor(y / BAND)) ?? []
    for (let n = 0; n < e.length; n += 4) {
      const xi = e[n], yi = e[n + 1], xj = e[n + 2], yj = e[n + 3]
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
    }
    return inside
  }
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

