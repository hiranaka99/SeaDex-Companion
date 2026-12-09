/** The Sonarr and Radarr webhook event names the app acts on, and what each asks of it. */

export type ArrSource = 'sonarr' | 'radarr'

/**
 * What a webhook event asks of the app: `add` scans a new title, `import` rescans a title the results already know,
 * `attention` brings the next import check forward, and `other` asks for nothing.
 */
export type ArrEventKind = 'add' | 'import' | 'attention' | 'other'

/** A Sonarr or Radarr webhook event, classified. `name` is the event type as the webhook sent it. */
export interface ArrWebhookEvent {
  source: ArrSource
  kind: ArrEventKind
  name: string
}

/** Events announcing a new title. It is scanned whether or not the results know it yet. */
const ADD_EVENTS: Record<ArrSource, Set<string>> = {
  sonarr: new Set(['seriesadd']),
  radarr: new Set(['movieadded']),
}
/** Events announcing imported files. Only titles already in the results are rescanned, so imports of other shows cost nothing. */
const IMPORT_EVENTS: Record<ArrSource, Set<string>> = {
  sonarr: new Set(['download', 'importcomplete']),
  radarr: new Set(['download']),
}
/** Events saying an import needs a person. They bring the next import check forward. */
const ATTENTION_EVENTS = new Set(['manualinteractionrequired'])

/** Classifies the event type a Sonarr or Radarr webhook sent, ignoring case. */
export function arrWebhookEvent(source: ArrSource, eventType: unknown): ArrWebhookEvent {
  const normalized = String(eventType || '').toLowerCase()
  const kind: ArrEventKind = ADD_EVENTS[source].has(normalized)
    ? 'add'
    : IMPORT_EVENTS[source].has(normalized)
      ? 'import'
      : ATTENTION_EVENTS.has(normalized)
        ? 'attention'
        : 'other'
  return { source, kind, name: String(eventType) }
}
