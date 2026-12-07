import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAniListRuntime,
  type AniList,
  type AniListOptions,
  type AniListScanner,
  type AniListTitleRequest,
  type AniListWarmTargets,
} from '../../server/anilist.js'
import type { SeasonMatch } from '../../server/season-layout.js'
import type { ChainEntry } from '../../server/types.js'

export interface TestAniListRuntime {
  readonly runtime: AniList
  readonly cacheFile: string
  restart(overrides?: AniListOptions): AniList
  fresh(overrides?: AniListOptions): AniList
  close(): void
}

/**
 * A fresh AniList runtime on its own temporary `anilist_cache.json`. Restores the default runtime
 * and deletes the temporary directory when `t` ends or when `close` is called.
 */
export function testAniListRuntime(
  t: { after(fn: () => void): void } | undefined,
  options: AniListOptions = {},
): TestAniListRuntime {
  const dir = fs.mkdtempSync(join(tmpdir(), 'anilist-runtime-'))
  const cacheFile = join(dir, 'anilist_cache.json')
  let settings = options
  const build = () =>
    createAniListRuntime({
      ...settings,
      cacheFile: settings.cacheFile !== undefined ? settings.cacheFile : cacheFile,
    })
  let runtime = build()
  let closed = false
  const handle: TestAniListRuntime = {
    get runtime() {
      return runtime
    },
    get cacheFile() {
      return settings.cacheFile ?? cacheFile
    },
    restart(overrides = {}) {
      settings = { ...settings, ...overrides }
      runtime = build()
      return runtime
    },
    fresh(overrides = {}) {
      fs.rmSync(handle.cacheFile, { force: true })
      return handle.restart(overrides)
    },
    close() {
      if (closed) return
      closed = true
      createAniListRuntime()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
  t?.after(handle.close)
  return handle
}

export interface AniListStubOptions {
  chain?: ChainEntry[] | ((title: string, request: AniListTitleRequest) => ChainEntry[] | Promise<ChainEntry[]>)
  season?: (ids: number[], season: number) => ChainEntry | null | Promise<ChainEntry | null>
  cachedIds?: Readonly<Record<string, number>>
  onWarm?: (
    targets: AniListWarmTargets,
    onLookup?: (title: string, done: number, total: number) => void,
  ) => void | Promise<void>
  onSave?: () => boolean
}

/** Lightweight AniList stub for non-AniList scan tests that do not exercise GraphQL or caching. */
export function stubAniList(options: AniListStubOptions = {}): AniListScanner {
  return {
    async warm(targets, onLookup) {
      await options.onWarm?.(targets, onLookup)
    },
    async resolveTitle(request) {
      const chain = request.requiredSeasons?.length
        ? typeof options.chain === 'function'
          ? await options.chain(request.title, request)
          : (options.chain ?? [])
        : []
      const matches = new Map<number, SeasonMatch>()
      if (request.manualSeasons) {
        for (const [season, ids] of request.manualSeasons) {
          const entry = options.season
            ? await options.season(ids, season)
            : {
                season: 1,
                id: ids[0],
                ids: [...ids],
                parts: ids.map(id => ({ id, episodeCount: 1 })),
              }
          matches.set(season, { entry, ids })
        }
      }
      const firstManualId = [...matches.values()].find(match => match.entry)?.entry?.id
      const groupId = chain[0]?.id ?? request.mappingId ?? options.cachedIds?.[request.title] ?? firstManualId ?? null
      return { chain, matches, groupId }
    },
    save: async () => options.onSave?.() ?? false,
  }
}
