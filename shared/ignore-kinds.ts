// The two kinds of ignore (see **Ignored** in `GLOSSARY.md` and ADR 0005): the kind an ignore is when none is given,
// and how each kind is named, wherever the server or the browser names one.

import type { IgnoreKind } from './contracts.js'

/**
 * The kind of an ignore that gives none: an ignore set without a kind, and rules and results saved before ignores had
 * kinds, last until the user restores them.
 */
export const ignoreKindOf = (kind: IgnoreKind | null | undefined): IgnoreKind => kind ?? 'always'

/** How each kind of ignore is named. */
export interface IgnoreKindLabels {
  /** The choice that sets it: "Ignore always". */
  choice: string
  /** What an ignored season or part reads, in its note: "Ignored". */
  note: string
  /** What follows a season's or part's name once it is ignored: "S01 ignored". */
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
