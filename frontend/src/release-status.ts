import { preferencesBlockAPart, privateOnly as onlyPrivate } from '../../shared/season-parts.js'
import {
  seasonStatus,
  upgradeWanted,
  type PreciseKind,
  type SeasonStatus,
  type StatusSource,
} from '../../shared/season-status.js'

/** The headline of a title's Release details; `seasonStatuses` are its seasons' statuses, where already known. */
export function releaseOverview(
  seasons: readonly StatusSource[],
  arr: string,
  seasonStatuses: readonly SeasonStatus[] = seasons.map(seasonStatus),
) {
  const statuses = seasonStatuses.map(status => status.precise)
  const count = (kind: PreciseKind) => statuses.filter(status => status.kind === kind).length
  const best = count('best'),
    review = count('review'),
    partial = count('partial'),
    missing = count('missing'),
    incomplete = count('incomplete')
  // Seasons SeaDex does list, but whose releases the saved preferences all exclude.
  const blocked = seasons.filter(
    (season, index) => statuses[index].kind === 'missing' && preferencesBlockAPart(season),
  ).length
  // Seasons SeaDex lists only on private trackers, in public-tracker mode.
  const privateOnly = seasons.filter(
    (season, index) => statuses[index].kind === 'missing' && !preferencesBlockAPart(season) && onlyPrivate(season),
  ).length
  const partialCoverage = seasonStatuses.filter(status => status.kind === 'partial').length
  const upgrades = seasonStatuses.filter(status => upgradeWanted(status) && status.kind !== 'review').length
  // Seasons whose every upgrade the user ignored: left out of the upgrades, as the card leaves them out.
  const ignored = seasonStatuses.filter(status => status.upgradeIgnored).length
  // Of those, the ones the headline has nothing else to say of: no episodes missing.
  const ignoredOnly = statuses.filter(
    (status, index) => seasonStatuses[index].upgradeIgnored && status.kind === 'upgrade',
  ).length
  const unit = arr === 'Radarr' ? 'movie' : 'season'
  const quantity = (n: number) => `${n} ${unit}${n === 1 ? '' : 's'}`
  const facts = [
    best && `${best} best owned`,
    upgrades && `${upgrades} upgradable`,
    review && `${review} ${review === 1 ? 'needs' : 'need'} a match review`,
    partialCoverage && `${partialCoverage} partially on SeaDex`,
    partial > partialCoverage && `${partial - partialCoverage} ownership unconfirmed`,
    missing > blocked + privateOnly && `${missing - blocked - privateOnly} not on SeaDex`,
    blocked && `${blocked} outside your preferences`,
    privateOnly && `${privateOnly} without a public release`,
    incomplete && `${incomplete} with missing episodes`,
    ignored && `${ignored} ignored`,
  ].filter((fact): fact is string => Boolean(fact))
  // The title already states one of these facts; the description only adds what the title does not say.
  const besides = (restated: string) => facts.filter(fact => !fact.includes(restated)).join(' · ')
  if (seasons.length > 0 && best === seasons.length)
    return {
      kind: 'best' as const,
      title: seasons.length === 1 ? 'Best release owned' : `Best releases owned for all ${quantity(seasons.length)}`,
      description: '',
    }
  // Best owned wherever an upgrade is still wanted: the title reads as its other seasons do.
  if (best > 0 && best + ignoredOnly === seasons.length)
    return {
      kind: 'best' as const,
      title: best === 1 ? `Best release owned for 1 ${unit}` : `Best releases owned for ${quantity(best)}`,
      description: besides('best owned'),
    }
  if (review)
    return {
      kind: 'review' as const,
      title: `${quantity(review)} ${review === 1 ? 'needs' : 'need'} a match review`,
      description: besides('match review') || 'SeaDex releases can be checked once the right AniList entry is chosen.',
    }
  if (upgrades)
    return {
      kind: 'upgrade' as const,
      title: `${quantity(upgrades)} can be upgraded`,
      description: besides('upgradable'),
    }
  if (incomplete)
    return {
      kind: 'incomplete' as const,
      title: 'Your library has missing episodes',
      description: besides('missing episodes'),
    }
  if (seasons.length > 0 && ignoredOnly === seasons.length)
    return {
      kind: 'ignored' as const,
      title: seasons.length === 1 ? 'Upgrade ignored' : `Upgrades ignored for all ${quantity(seasons.length)}`,
      description: besides('ignored'),
    }
  if (missing === seasons.length && blocked === missing)
    return { kind: 'missing' as const, title: 'No listed release fits your preferences', description: '' }
  if (missing === seasons.length && privateOnly === missing)
    return { kind: 'missing' as const, title: 'No release on a public tracker', description: '' }
  if (missing === seasons.length)
    return { kind: 'missing' as const, title: 'No releases found on SeaDex', description: besides('not on SeaDex') }
  return { kind: 'partial' as const, title: 'Some releases still need checking', description: facts.join(' · ') }
}
