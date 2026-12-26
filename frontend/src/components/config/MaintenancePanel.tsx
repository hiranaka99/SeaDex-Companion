import Icon from '../Icons'
import { buttonBase, cx } from '../../styles'
import { displayDateTime } from '../../datetime'
import type { ScannedDataInfo } from '../../types'
import { subheading } from './parts'
import { SettingsPanel } from './SettingsTabs'

interface Props {
  base: string
  active: boolean
  scannedData: ScannedDataInfo | null
  cacheInvalid: boolean
  onClearData: () => void
}

export default function MaintenancePanel({ base, active, scannedData, cacheInvalid, onClearData }: Props) {
  return (
    <SettingsPanel base={base} tab="maintenance" active={active}>
      <section className="rounded-2xl border border-bad/30 bg-bad/5 p-5">
        <header className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 max-[600px]:grid-cols-[auto_minmax(0,1fr)]">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-bad/10 text-bad">
            <Icon name="trash" size={19} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className={subheading}>Scanned data</h3>
            <p className="mt-1 mb-0 text-xs text-muted">
              Clear saved scan results and the AniList lookup cache if cached data becomes stale or corrupted.
              Configuration and download tracking are preserved.
            </p>
            {scannedData && (
              <div className="mt-2 flex flex-wrap gap-2 text-xs">
                <span className="rounded-full border border-line bg-canvas-soft px-2 py-1 text-muted">
                  {scannedData.results} saved result{scannedData.results === 1 ? '' : 's'}
                </span>
                <span className="rounded-full border border-line bg-canvas-soft px-2 py-1 text-muted">
                  {scannedData.cache_entries} AniList cache entr{scannedData.cache_entries === 1 ? 'y' : 'ies'}
                </span>
                <span className="rounded-full border border-line bg-canvas-soft px-2 py-1 text-muted">
                  {scannedData.last_run ? `Last scan ${displayDateTime(scannedData.last_run)}` : 'No completed scan'}
                </span>
                {cacheInvalid && (
                  <span className="rounded-full border border-bad/35 bg-bad/8 px-2 py-1 font-bold text-bad">
                    Invalid cached data detected
                  </span>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className={cx(
              buttonBase,
              'justify-center border-bad/35 bg-bad/10 text-bad hover:bg-bad/18 max-[600px]:col-span-2',
            )}
            onClick={onClearData}
          >
            <Icon name="trash" size={16} />
            Clear scanned data
          </button>
        </header>
      </section>
    </SettingsPanel>
  )
}
