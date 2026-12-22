import { memo } from 'react'
import { selectedEpisodes, wantedParts } from '../../../shared/download-plan'
import { episodeNumbersLabel } from '../../../shared/releases'
import type { SeasonSummary } from '../season-summary'
import { missingEpisodesText } from '../title-summary'
import type { ResultItem } from '../types'
import { formatBytes } from '../utils'
import DetailsReading from './DetailsReading'

function SeasonComparison({ season, summary }: { season: ResultItem; summary: SeasonSummary }) {
  const targets = wantedParts(season).map(part => part.options[0].release)
  const listedBelow = summary.namedParts.length > 1 && targets.length > 0
  const sizes = targets.map(release => release.size)
  return (
    <section className="mb-4 flex min-w-0 flex-col gap-3 text-sm wrap-anywhere" aria-label="Release comparison">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="m-0 text-base font-bold">{summary.name}</h4>
        <DetailsReading reading={summary.reading} />
      </div>
      {!summary.match.review && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <p className="text-xs font-semibold text-muted">In your library</p>
              <p className="text-base font-bold">{season.have.join(', ') || 'Group unknown'}</p>
              <p className="text-muted">{formatBytes(season.local_size) || 'Size unknown'}</p>
              {!!season.missing_episode_count && (
                <p className="text-warn">{missingEpisodesText(season.missing_episode_count)}</p>
              )}
            </div>
            <div className="space-y-1 border-l border-line pl-3">
              <p className="text-xs font-semibold text-accent-bright">
                {targets.length > 1 && listedBelow
                  ? 'Suggested upgrades'
                  : targets.length
                    ? 'Suggested upgrade'
                    : 'SeaDex recommendation'}
              </p>
              {listedBelow ? (
                <>
                  <p className="text-base font-bold">
                    {targets.length} {targets.length === 1 ? 'release' : 'releases'}
                  </p>
                  <p className="text-muted">
                    {sizes.every(size => size > 0)
                      ? `${formatBytes(sizes.reduce((sum, size) => sum + size, 0))} listed · details below`
                      : 'Details below'}
                  </p>
                </>
              ) : targets.length ? (
                targets.map((release, index) => (
                  <div key={index}>
                    <p className="text-base font-bold">{release.releaseGroup}</p>
                    <p className="text-muted">
                      {[
                        release.part,
                        release.episode_selection && episodeNumbersLabel(selectedEpisodes(release.episode_selection)),
                        release.size ? `${formatBytes(release.size)} listed` : 'Size unknown',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                ))
              ) : summary.unavailable || !season.best_group ? (
                <p className="text-muted">No recommendation available</p>
              ) : (
                <>
                  <p className="text-base font-bold">{season.best_group}</p>
                  <p className="text-muted">{formatBytes(season.best_size) || 'Size unknown'}</p>
                </>
              )}
            </div>
          </div>
          {!!summary.mismatched.length && (
            <p className="text-warn">Your {summary.mismatched.join(', ')} files differ from the listed release.</p>
          )}
        </>
      )}
    </section>
  )
}

export default memo(SeasonComparison)
