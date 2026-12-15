import { api } from './http.js'
import { arrWrite, forEachArrInstance, inEditBatches, type ArrWriteInput } from './arr-writes.js'
import { log } from './logging.js'
import { forEachBounded } from './concurrency.js'
import { errorMessage } from '../shared/errors.js'
import { withArrApi, readTags } from './library.js'
import { configuredArrInstances, type ArrInstance } from '../shared/arr-instances.js'
import { libraryItemKey } from './user-rules.js'
import { seasonIgnored, wantedParts } from '../shared/download-plan.js'
import { isUnmatched } from '../shared/season-parts.js'
import { offeredNothing, seasonStatusWithoutIgnores } from '../shared/season-status.js'
import type { ArrTagKey } from '../shared/settings.js'
import type { Config, JsonObject, LocalItem, ResultItem } from './types.js'

export type TagState = 'best' | 'upgrade' | 'unlisted' | 'review'
export const TAG_SETTINGS: Record<TagState, ArrTagKey> = {
  best: 'arr_tag_best',
  upgrade: 'arr_tag_upgrade',
  unlisted: 'arr_tag_unlisted',
  review: 'arr_tag_review',
}

export function titleTagState(seasons: ResultItem[]): TagState | null {
  if (!seasons.length) return null
  if (seasons.some(isUnmatched)) return 'review'
  if (seasons.some(season => wantedParts(season).length > 0)) return 'upgrade'
  const readings = seasons.map(season => ({ season, reading: seasonStatusWithoutIgnores(season) }))
  const counted = readings.filter(({ season }) => !seasonIgnored(season))
  if (counted.length && counted.every(({ reading }) => reading.kind === 'best')) return 'best'
  if (readings.every(({ reading }) => offeredNothing(reading))) return 'unlisted'
  return null
}

async function applyTag(
  instance: ArrInstance,
  base: string,
  tagId: number,
  ids: number[],
  applyTags: 'add' | 'remove',
): Promise<void> {
  const [path, field] = instance.kind === 'sonarr' ? ['series/editor', 'seriesIds'] : ['movie/editor', 'movieIds']
  await inEditBatches(ids, async batch => {
    await arrWrite(instance, `${base}/${path}`, 'PUT', { [field]: batch, tags: [tagId], applyTags })
  })
}

export async function syncArrTags(config: Config, input: ArrWriteInput): Promise<void> {
  if (!config.arr_tags_enabled) return
  const states = (Object.keys(TAG_SETTINGS) as TagState[]).filter(state => config[TAG_SETTINGS[state]])
  if (!states.length) return
  await forEachArrInstance(input, config, 'Status tags', async (instance, items, seasonsByTitle) => {
    const outOfScope = input.outOfScope.filter(item => item.instance === instance.id)
    if (!items.length && !outOfScope.length) return
    await withArrApi(instance, async base => {
      const tagIds = input.tags?.[instance.id] ?? (await readTags(instance, base))
      const stateOf = new Map(
        items.map(item => [Number(item.id), titleTagState(seasonsByTitle.get(libraryItemKey(item)) || [])]),
      )
      let added = 0,
        removed = 0
      for (const state of states) {
        const label = config[TAG_SETTINGS[state]]
        let tagId = tagIds.get(label)
        const carries = (tags: number[] | undefined) => tagId !== undefined && Boolean(tags?.includes(tagId))
        const wanted = (item: LocalItem) => stateOf.get(Number(item.id)) === state
        const add = items.filter(item => wanted(item) && !carries(item.tags)).map(item => Number(item.id))
        const remove = [
          ...items.filter(item => !wanted(item) && carries(item.tags)).map(item => Number(item.id)),
          ...outOfScope.filter(item => carries(item.tags)).map(item => item.id),
        ]
        if (add.length && tagId === undefined) {
          tagId = Number((await arrWrite(instance, `${base}/tag`, 'POST', { label })).id)
          if (!Number.isInteger(tagId))
            throw new Error(`${instance.name} did not return an ID for the new tag "${label}"`)
        }
        if (tagId === undefined) continue
        await applyTag(instance, base, tagId, add, 'add')
        await applyTag(instance, base, tagId, remove, 'remove')
        added += add.length
        removed += remove.length
      }
      if (added || removed) log('INFO', `Status tags updated in ${instance.name}: ${added} added, ${removed} removed`)
    })
  })
}

export async function removeArrTags(config: Config): Promise<{ removed: number; errors: Record<string, string> }> {
  const labels = Object.values<ArrTagKey>(TAG_SETTINGS)
    .map(key => config[key])
    .filter(Boolean)
  const errors: Record<string, string> = {}
  let removed = 0
  const instances = configuredArrInstances(config)
  await forEachBounded(instances, instances.length, async instance => {
    try {
      await withArrApi(instance, async base => {
        const tagIds = await readTags(instance, base)
        const managed = labels.map(label => tagIds.get(label)).filter((id): id is number => id !== undefined)
        if (!managed.length) return
        const titles = (await api(
          `${base}/${instance.kind === 'sonarr' ? 'series' : 'movie'}`,
          instance.key,
          {},
          instance.kind === 'sonarr',
        )) as JsonObject[]
        for (const tagId of managed) {
          const ids = titles
            .filter(title => Array.isArray(title.tags) && title.tags.map(Number).includes(tagId))
            .map(title => Number(title.id))
          await applyTag(instance, base, tagId, ids, 'remove')
          removed += ids.length
        }
      })
    } catch (error) {
      errors[instance.name] = errorMessage(error)
    }
  })
  log(
    Object.keys(errors).length ? 'WARNING' : 'INFO',
    `Status tags removed from ${removed} title(s)${Object.keys(errors).length ? `; failed for ${Object.keys(errors).join(', ')}` : ''}`,
  )
  return { removed, errors }
}
