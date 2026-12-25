import type { CredentialId } from '../../../../shared/contracts.js'
import type { MissingCredential } from '../../../../shared/lost-credentials.js'

interface Props {
  missing: readonly MissingCredential[]
  onNotNeeded: (id: CredentialId) => void
}

export default function LostCredentials({ missing, onNotNeeded }: Props) {
  return (
    <div role="alert" className="mb-4 rounded-xl border border-bad/30 bg-bad/8 px-4 py-3 text-sm text-ink">
      <strong className="block text-bad">Some of your saved credentials were lost</strong>
      <p className="mt-1 mb-0">
        The key that encrypted them is gone. Enter these again and save. Until then the app does not use their services
        {missing.some(({ library }) => library) ? ', and scans wait' : ''}.
      </p>
      <ul className="m-0 mt-2 grid list-none gap-1 p-0">
        {missing.map(({ id, label }) => (
          <li key={id} className="flex flex-wrap items-center gap-x-3">
            <span className="font-semibold">{label}</span>
            {!id.startsWith('arr:') && (
              <button
                type="button"
                className="touch-target cursor-pointer rounded-lg px-2 py-1 text-xs font-bold text-accent-bright hover:bg-accent/10"
                aria-label={`${label} is not needed`}
                onClick={() => onNotNeeded(id)}
              >
                Not needed
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-1 mb-0 text-xs text-muted">
        Choose Not needed for one you never had, such as a qBittorrent that asks for no password, and then save.
      </p>
    </div>
  )
}
