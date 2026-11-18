/** How long one slice of the work may take, ms: a frame has 16, and the map wants most of them. */
const SLICE_MS = 4

/**
 * Runs `work` a slice at a time, each up to SLICE_MS between its yields, a task of its own, so the
 * map draws its frames in between rather than freezing while it is done. Returns a function that
 * stops it, for work begun anew before it is done.
 */
export function runSliced(work: Generator<unknown, void>): () => void {
  let timer = 0
  let stopped = false
  const step = () => {
    if (stopped) return
    const end = performance.now() + SLICE_MS
    while (performance.now() < end) if (work.next().done) return
    timer = window.setTimeout(step, 0)
  }
  step()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
