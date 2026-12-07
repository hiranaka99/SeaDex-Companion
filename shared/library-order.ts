/** Where a row sits in the library: its title, its season (none for a movie) and its part (`''` for the unnamed one). */
export interface LibraryPlace {
  title: string
  season: number | null
  part: string
}

const titleOrder = new Intl.Collator(undefined, { sensitivity: 'base' })
const partOrder = new Intl.Collator()

/** Orders rows as the library reads: by title, ignoring case and accents, then season, a movie first, then part. */
export const byTitleSeasonPart = (a: LibraryPlace, b: LibraryPlace): number =>
  titleOrder.compare(a.title, b.title) || (a.season || 0) - (b.season || 0) || partOrder.compare(a.part, b.part)
