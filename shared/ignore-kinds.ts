import type { IgnoreKind } from './contracts.js'

export const ignoreKindOf = (kind: IgnoreKind | null | undefined): IgnoreKind => kind ?? 'always'

export interface IgnoreKindLabels {
  choice: string
  note: string
  ignored: string
}

export const IGNORE_KIND_LABELS: Record<IgnoreKind, IgnoreKindLabels> = {
  until_targets_change: {
    choice: 'Ignore until SeaDex changes',
    note: 'Ignored until SeaDex changes',
    ignored: 'ignored until SeaDex changes',
  },
  always: { choice: 'Ignore always', note: 'Ignored', ignored: 'ignored' },
}
