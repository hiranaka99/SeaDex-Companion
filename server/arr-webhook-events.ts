export type ArrSource = 'sonarr' | 'radarr'

export type ArrEventKind = 'add' | 'import' | 'attention' | 'other'

export interface ArrWebhookEvent {
  source: ArrSource
  kind: ArrEventKind
  name: string
}

const ADD_EVENTS: Record<ArrSource, Set<string>> = {
  sonarr: new Set(['seriesadd']),
  radarr: new Set(['movieadded']),
}
const IMPORT_EVENTS: Record<ArrSource, Set<string>> = {
  sonarr: new Set(['download', 'importcomplete']),
  radarr: new Set(['download']),
}
const ATTENTION_EVENTS = new Set(['manualinteractionrequired'])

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
