export async function withFetch<T>(handler: typeof fetch, action: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = handler
  try {
    return await action()
  } finally {
    globalThis.fetch = original
  }
}

export function countHostOverlap(handler: typeof fetch) {
  const waiting = new Map<string, number>()
  const seen = { most: 0 }
  const counted: typeof fetch = async (input, init) => {
    const host = new URL(String(input)).host
    waiting.set(host, (waiting.get(host) || 0) + 1)
    seen.most = Math.max(seen.most, [...waiting.values()].filter(Boolean).length)
    await new Promise(resolve => setTimeout(resolve, 10))
    waiting.set(host, waiting.get(host)! - 1)
    return handler(input, init)
  }
  return { handler: counted, seen }
}
