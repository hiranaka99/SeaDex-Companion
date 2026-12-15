export interface LibraryPlace {
  title: string
  season: number | null
  part: string
}

const titleOrder = new Intl.Collator(undefined, { sensitivity: 'base' })
const partOrder = new Intl.Collator()

export const byTitleSeasonPart = (a: LibraryPlace, b: LibraryPlace): number =>
  titleOrder.compare(a.title, b.title) || (a.season || 0) - (b.season || 0) || partOrder.compare(a.part, b.part)
