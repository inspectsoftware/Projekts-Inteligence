import { useEffect, useState } from 'react'

type Uplink = { state: 'connecting' } | { state: 'up'; commit: string } | { state: 'down' }

/** Whether the server answers, and which build it runs. */
export function useUplink(): Uplink {
  const [uplink, setUplink] = useState<Uplink>({ state: 'connecting' })

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/health', { signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<{ commit: string }>) : Promise.reject(new Error(String(res.status)))))
      .then((health) => setUplink({ state: 'up', commit: health.commit }))
      .catch(() => {
        if (!controller.signal.aborted) setUplink({ state: 'down' })
      })
    return () => controller.abort()
  }, [])

  return uplink
}
