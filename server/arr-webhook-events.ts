import type { ArrKind } from '../shared/contracts.js'

export interface ArrWebhookEvent {
  source: ArrKind
  kind: 'add' | 'import' | 'attention' | 'other'
  name: string
}

const EVENT_KINDS = new Map<string, ArrWebhookEvent['kind']>([
  ['seriesadd', 'add'],
  ['movieadded', 'add'],
  ['download', 'import'],
  ['manualinteractionrequired', 'attention'],
])

export function arrWebhookEvent(source: ArrKind, eventType: unknown): ArrWebhookEvent {
  const name = String(eventType)
  return { source, kind: EVENT_KINDS.get(name.toLowerCase()) ?? 'other', name }
}
