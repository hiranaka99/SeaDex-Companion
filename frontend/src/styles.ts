import type { DownloadPhase } from '../../shared/download-contracts.js'

export const cx = (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ')

export const buttonBase =
  'touch-target inline-flex cursor-pointer items-center gap-2 whitespace-normal rounded-control border px-4 py-2.5 text-sm font-semibold transition-[color,background-color,border-color,opacity,transform,translate] duration-150 [&_svg]:shrink-0 disabled:cursor-not-allowed disabled:opacity-60'

export const buttonPrimary = `${buttonBase} border-transparent bg-linear-to-b from-accent-bright to-accent text-on-accent shadow-[0_6px_18px_rgba(79,140,255,0.35)] enabled:hover:-translate-y-px enabled:hover:shadow-[0_10px_24px_rgba(79,140,255,0.45)]`

export const control =
  'rounded-control border border-muted-dim/65 bg-panel px-3.5 py-2.5 text-sm text-ink outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-muted-dim max-[600px]:text-base focus:border-accent focus:shadow-[0_0_0_3px_rgba(79,140,255,0.12)]'

export function downloadTextTone(state: DownloadPhase): string {
  if (state === 'complete' || state === 'seeding') return 'text-good'
  if (state === 'error' || state === 'missing') return 'text-bad'
  if (state === 'paused' || state === 'acceptance_unknown' || state === 'unavailable') return 'text-warn'
  return 'text-accent-bright'
}
