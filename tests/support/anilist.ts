import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAniListRuntime,
  type AniList,
  type AniListOptions,
  type AniListScanner,
  type AniListTitleRequest,
} from '../../server/anilist.js'
import type { SeasonMatch } from '../../server/season-layout.js'
import type { ChainEntry, JsonObject } from '../../server/types.js'

export function parseGraphQL(init?: RequestInit) {
  const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: JsonObject }
  const pages: number[][] = []
  if (Array.isArray(variables.ids)) {
    for (const ids of Object.values(variables)) {
      const index = pages.length
      const suffix = index || ''
      assert.ok(Array.isArray(ids) && ids.length > 0 && ids.length <= 50)
      assert.equal(variables[`ids${suffix}`], ids)
      assert.ok(
        query.includes(`${index ? `Page${index}:` : ''}Page(page:1,perPage:50){media(id_in:$ids${suffix},type:ANIME)`),
      )
      pages.push(ids)
    }
  }
  return { query, variables, pages }
}

export function metadataPages(pages: number[][], read: (id: number) => JsonObject) {
  return Object.fromEntries(
    pages.map((ids, index) => [`Page${index || ''}`, { media: ids.map(id => read(id)).reverse() }]),
  )
}

export interface TestAniListRuntime {
  readonly runtime: AniList
  readonly cacheFile: string
  restart(overrides?: AniListOptions): AniList
  fresh(overrides?: AniListOptions): AniList
  close(): void
}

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
    requests: readonly AniListTitleRequest[],
    onLookup?: (title: string, done: number, total: number) => void,
  ) => void | Promise<void>
  onSave?: () => boolean
}

export function stubAniList(options: AniListStubOptions = {}): AniListScanner {
  return {
    async warm(requests, onLookup) {
      await options.onWarm?.(requests, onLookup)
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
