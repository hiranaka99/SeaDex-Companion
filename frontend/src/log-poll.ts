import { getLogs } from './api.js'
import { parseLogLineId } from '../../shared/contracts.js'
import { liveEvents } from './live-events.js'
import { followLiveTopic, type LiveTab, type LiveTopicFollower } from './live-topic.js'
import { browserPage } from './page-environment.js'

export const LOG_POLL_MS = 3000

export interface LogPollHandlers {
  lines(lines: string[]): void
  failed(error: unknown): void
  streaming?(live: boolean): void
}

export interface LogPollOptions extends LiveTab {
  read?: typeof getLogs
}

export type LogPoll = Pick<LiveTopicFollower, 'restart' | 'stop'>

export function logPoll(
  limit: number,
  handlers: LogPollHandlers,
  { events = liveEvents, page = browserPage, read = getLogs }: LogPollOptions = {},
): LogPoll {
  let shown: string[] = []
  let last: ReturnType<typeof parseLogLineId> = null
  const show = (lines: string[]) => {
    shown = lines
    handlers.lines(shown)
  }
  const follower: LiveTopicFollower = followLiveTopic(
    {
      events: ['log', 'log_reset'],
      read: () => read(limit),
      takeRead: data => {
        last = parseLogLineId(data.last_id)
        show((data.lines || []).slice(-limit))
        return LOG_POLL_MS
      },
      takeEvent: streamed => {
        const id = parseLogLineId(streamed.data.id)
        const ahead = last !== null && id !== null && id.epoch === last.epoch ? id.number - last.number : null
        if (streamed.name === 'log_reset') {
          if (ahead === null || ahead > 0) follower.readNow()
          return
        }
        if (ahead !== null && ahead <= 0) return
        if (ahead === 1) {
          last = id
          return show([...shown, streamed.data.line].slice(-limit))
        }
        follower.readNow()
      },
      failed: error => {
        handlers.failed(error)
        return LOG_POLL_MS
      },
      connection: live => handlers.streaming?.(live),
    },
    events,
    page,
  )
  return follower
}
