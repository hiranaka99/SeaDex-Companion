import { request, type IncomingHttpHeaders } from 'node:http'

/** One server-sent event as the browser's `EventSource` would hand it over. */
export interface StreamedEvent {
  event: string
  data: string
  /** The event's own `id:` field, when it has one. */
  id?: string
}

/** An open event stream as it arrives on the wire. */
export interface OpenEventStream {
  status: number
  headers: IncomingHttpHeaders
  /** Every byte received so far, as text. */
  received(): string
  /** The data of every `heartbeat` event received so far, in order; `next` never hands these over. */
  heartbeats(): string[]
  /**
   * The next event not yet taken, other than heartbeats, waiting for it to arrive; rejects after `timeoutMs` or when
   * the stream ends.
   */
  next(timeoutMs?: number): Promise<StreamedEvent>
  /** Resolves once the server has ended the stream. */
  ended: Promise<void>
  /** Drops the connection from the client's side. */
  close(): void
}

/**
 * Opens `url` as an event stream and parses its frames as they arrive, without waiting for the response to end.
 * Comment lines are kept in `received()` only, and `heartbeat` events in `heartbeats()`.
 */
export function openEventStream(url: string, headers: Record<string, string> = {}): Promise<OpenEventStream> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { headers }, response => {
      response.setEncoding('utf8')
      let text = ''
      let pending = ''
      const events: StreamedEvent[] = []
      const heartbeats: string[] = []
      const waiting: Array<() => void> = []
      let finished = false
      const wake = () => {
        for (const waiter of waiting.splice(0)) waiter()
      }
      response.on('data', (chunk: string) => {
        text += chunk
        pending += chunk
        let end: number
        while ((end = pending.indexOf('\n\n')) !== -1) {
          const frame = pending.slice(0, end)
          pending = pending.slice(end + 2)
          let event = 'message'
          let id: string | undefined
          const data: string[] = []
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('id:')) id = line.slice(3).trim()
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
          }
          if (!data.length) continue
          if (event === 'heartbeat') heartbeats.push(data.join('\n'))
          else events.push({ event, data: data.join('\n'), ...(id === undefined ? {} : { id }) })
        }
        wake()
      })
      const ended = new Promise<void>(done =>
        response.once('close', () => {
          finished = true
          wake()
          done()
        }),
      )
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        received: () => text,
        heartbeats: () => [...heartbeats],
        async next(timeoutMs = 2_000) {
          const deadline = Date.now() + timeoutMs
          while (!events.length) {
            if (finished) throw new Error('The event stream ended')
            const left = deadline - Date.now()
            if (left <= 0) throw new Error(`No event arrived within ${timeoutMs} ms`)
            await new Promise<void>(resume => {
              const timer = setTimeout(resume, left)
              waiting.push(() => {
                clearTimeout(timer)
                resume()
              })
            })
          }
          return events.shift() as StreamedEvent
        },
        ended,
        close: () => sent.destroy(),
      })
    })
    sent.on('error', reject)
    sent.end()
  })
}
