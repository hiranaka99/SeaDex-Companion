import { cx } from '../styles'

export default function ReleaseTags({ tags }: { tags: readonly string[] }) {
  return tags.map(tag => (
    <span
      key={tag}
      className={cx(
        'release-tag rounded-md px-1.5 py-0.5 text-xs font-semibold',
        tag === 'Dual Audio' ? 'bg-sky/10 text-sky' : 'bg-purple/10 text-purple',
      )}
    >
      {tag}
    </span>
  ))
}
