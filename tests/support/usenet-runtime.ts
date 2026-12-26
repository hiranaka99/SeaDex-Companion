import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { usenetCacheAbsorbedJournalFile, usenetCacheJournalFile } from '../../server/usenet-cache.js'
import { usenetSearchJournalFile } from '../../server/usenet-search-store.js'
import type { Config, ResultItem } from '../../server/types.js'
import { observeUsenetHash } from '../../server/usenet.js'
import {
  createUsenetRuntime,
  readLedger,
  usenetRuntime,
  type UsenetRuntime,
  type UsenetRuntimeOptions,
} from '../../server/usenet-runtime.js'
import type { UsenetUnitState } from '../../shared/usenet-contracts.js'

export interface TestUsenetRuntime {
  readonly runtime: UsenetRuntime
  readonly paths: { cache: string; search: string; nzbs: string }
  restart(overrides?: UsenetRuntimeOptions): UsenetRuntime
  fresh(overrides?: UsenetRuntimeOptions): UsenetRuntime
  close(): void
}

export function testUsenetRuntime(
  t: { after(fn: () => void): void } | undefined,
  options: UsenetRuntimeOptions = {},
): TestUsenetRuntime {
  const dir = fs.mkdtempSync(join(tmpdir(), 'usenet-runtime-'))
  const paths = {
    cache: join(dir, 'usenet_cache.json'),
    search: join(dir, 'usenet_search.json'),
    nzbs: join(dir, 'nzbs'),
  }
  let settings = options
  const build = () =>
    createUsenetRuntime({
      ...settings,
      paths: { ...paths, ...settings.paths },
      pacing: {
        hashes: { foregroundMinIntervalMs: 0, backgroundMinIntervalMs: 0, ...settings.pacing?.hashes },
        search: { foregroundMinIntervalMs: 0, backgroundMinIntervalMs: 0, ...settings.pacing?.search },
      },
    })
  let runtime = build()
  let closed = false
  const handle: TestUsenetRuntime = {
    get runtime() {
      return runtime
    },
    get paths() {
      return { ...paths, ...settings.paths }
    },
    restart(overrides = {}) {
      settings = {
        ...settings,
        ...overrides,
        paths: { ...settings.paths, ...overrides.paths },
        pacing: { ...settings.pacing, ...overrides.pacing },
      }
      runtime = build()
      return runtime
    },
    fresh(overrides = {}) {
      const { cache, search, nzbs } = handle.paths
      for (const file of [
        cache,
        usenetCacheJournalFile(cache),
        usenetCacheAbsorbedJournalFile(cache),
        search,
        usenetSearchJournalFile(search),
        nzbs,
      ])
        fs.rmSync(file, { recursive: true, force: true })
      return handle.restart(overrides)
    },
    close() {
      if (closed) return
      closed = true
      createUsenetRuntime()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
  t?.after(handle.close)
  return handle
}

export function sweepResults(config: Config, results: ResultItem[], reason: string): void {
  usenetRuntime().resultsChanged(config, results, readLedger(), reason)
}

/** The state a stored observation gives, asking no provider. */
export const cachedHashState = (config: Config, hash: string): UsenetUnitState =>
  observeUsenetHash(config, hash, false, new Set([hash])).state
