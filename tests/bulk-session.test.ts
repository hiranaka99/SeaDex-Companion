import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { DownloadCancelResult, DownloadJobStatus } from '../shared/download-contracts.js'
import { createBulkJobStore } from '../frontend/src/bulk-job-store.js'
import { createBulkOperation } from '../frontend/src/bulk-operation.js'
import { browserPlanStorage, planPick, planRows, type PlanPicks } from '../frontend/src/upgrade-plan.js'
import { createBulkSession, type BulkReviewSnapshot } from '../frontend/src/bulk-session.js'
import type { ResultItem } from '../frontend/src/types.js'
import { fakeLiveEvents, fakeStatusFeed } from './support/live-stream.js'
import { librarySeason, type SeasonFields } from './support/results.js'

function unit(name: string) {
  return {
    unit_id: `torrent:${name}`,
    protocol: 'torrent' as const,
    source_hash: name.padEnd(40, '0'),
    label: name,
    selections: [{ key: name, release: 0 }],
  }
}
const failure = (name: string) => ({ ...unit(name), code: 'client_error', error: `${name} timed out` })

function job(id: string | null, changes: Partial<DownloadJobStatus> = {}): DownloadJobStatus {
  return { id, ok: true, finished: false, pending: [], added: [], existing: [], failures: [], targets: [], ...changes }
}

const result = (key: string) => ({ key, title: key, releases: [] as ResultItem['releases'] }) as ResultItem
const SNAPSHOT: BulkReviewSnapshot = {
  filtered: [result('one'), result('two')],
  all: [result('one'), result('two'), result('three')],
  counts: { filtered: 2, all: 3 },
  description: 'Search: one',
}

const planOf = (...keys: string[]): PlanPicks =>
  new Map(keys.map(key => [`${key}::all`, { identity: `${key} release`, label: key }]))

/** Tabs of one browser: a write reaches the others as the storage event a browser sends them. */
function browserStorage(stored = new Map<string, string>()) {
  const pages = new Set<EventTarget>()
  const forTab = () => {
    const page = new EventTarget()
    pages.add(page)
    const wrote = (key: string) => {
      for (const other of pages) if (other !== page) other.dispatchEvent(Object.assign(new Event('storage'), { key }))
    }
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        stored.set(key, value)
        wrote(key)
      },
      removeItem: (key: string) => {
        stored.delete(key)
        wrote(key)
      },
    }
    return browserPlanStorage('Tester', storage, page)
  }
  return { stored, forTab }
}

class ExpiredReview extends Error {}

function tab(stored = new Map<string, string>(), plans = browserStorage(stored).forTab()) {
  const { page, events } = fakeLiveEvents({ eventSource: false })
  const jobs = { current: job(null, { finished: true }) }
  const store = createBulkJobStore({
    events,
    statuses: fakeStatusFeed(),
    page: page.page,
    read: async () => jobs.current,
  })
  const operation = createBulkOperation({
    jobs: store,
    storage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value) },
  })
  const toasts: string[] = []
  const counts = { invalidated: 0 }
  const requests: unknown[][] = []
  let startJob: () => Promise<{ job_id: string }> = async () => ({ job_id: 'job-1' })
  let cancel: () => Promise<DownloadCancelResult> = async () => ({ ok: true, removed: [], failures: [] })
  const session = createBulkSession({
    plans,
    api: {
      reviewExpired: error => error instanceof ExpiredReview,
      startDownloadJob: (planId, acknowledge) => {
        requests.push(['start', planId, acknowledge])
        return startJob()
      },
      cancelDownloads: (recordIds, deleteFiles) => {
        requests.push(['cancel', recordIds, deleteFiles])
        return cancel()
      },
    },
    jobs: store,
    operation,
    downloads: {
      invalidateDownloadProgress: () => {
        counts.invalidated++
      },
    },
    notify: (message, tone) => void toasts.push(`${tone}: ${message}`),
  })
  const stop = session.subscribe(() => {})
  return {
    session,
    operation,
    jobs,
    page,
    toasts,
    counts,
    requests,
    view: () => session.getSnapshot(),
    answerStart(answer: () => Promise<{ job_id: string }>) {
      startJob = answer
    },
    answerCancel(answer: () => Promise<DownloadCancelResult>) {
      cancel = answer
    },
    async finish(finished: DownloadJobStatus) {
      jobs.current = finished
      page.runAll()
      await settle()
      await settle()
    },
    stop,
  }
}

async function startBatch(t: ReturnType<typeof tab>, running = job('job-1', { pending: [unit('a'), unit('b')] })) {
  await settle()
  t.session.open('start', SNAPSHOT)
  t.jobs.current = running
  const started = t.session.start('plan-1', { whole_source: true }, ['Show::all'])
  await settle()
  await settle()
  return { started }
}

test('a batch that sends every download says how many were sent, and reads the download progress again', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    assert.equal(t.view().busy, 'start')
    assert.deepEqual(t.requests, [['start', 'plan-1', { whole_source: true }]])
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
    assert.deepEqual(t.toasts, ['success: Sent 2 downloads'])
    assert.equal(t.counts.invalidated, 1)
    assert.equal(t.view().busy, null)
    assert.equal(t.view().reviewing, 'start', 'The review stays open on its outcome')
  } finally {
    t.stop()
  }
})

test('saved selections survive a browser reload and clear only after an explicit reset or accepted submission', async () => {
  const stored = new Map<string, string>()
  const original = tab(stored)
  const picks = new Map([
    ['Show::all', { identity: 'release', label: 'Show', protocol: 'usenet' as const }],
    ['Second::all', { identity: 'other', label: 'Second', protocol: 'torrent' as const }],
  ])
  original.session.save(picks)
  original.stop()
  const t = tab(stored)
  try {
    assert.deepEqual(t.view().saved, picks)
    t.session.open('start', SNAPSHOT)
    assert.equal(t.view().scope, 'saved')
    assert.equal(t.requests.length, 0)
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
    const next = tab(stored)
    assert.deepEqual([...next.view().saved.keys()], ['Second::all'])
    next.session.clear()
    next.stop()
    const cleared = tab(stored)
    cleared.session.open('start', SNAPSHOT)
    assert.deepEqual([cleared.view().picks.size, cleared.view().scope], [0, 'filtered'])
    cleared.stop()
  } finally {
    t.stop()
  }
})

test('clearing the plan stays on it, with nothing picked', () => {
  const t = tab()
  try {
    t.session.save(planOf('one', 'two'))
    t.session.open('start', SNAPSHOT)
    t.session.clear()
    const { reviewing, scope, picks, results } = t.view()
    assert.deepEqual([reviewing, scope, picks.size, results], ['start', 'filtered', 0, SNAPSHOT.filtered])
  } finally {
    t.stop()
  }
})

test('two tabs add to one plan, and neither undoes what the other changed', () => {
  const browser = browserStorage()
  const first = tab(browser.stored, browser.forTab())
  const second = tab(browser.stored, browser.forTab())
  try {
    first.session.save(planOf('one', 'two'))
    first.session.open('start', SNAPSHOT)
    second.session.save(planOf('three'))
    assert.deepEqual([...first.view().saved.keys()], ['one::all', 'two::all', 'three::all'])
    assert.deepEqual([...first.view().listed!.keys()], ['one::all', 'two::all', 'three::all'])
    first.session.save(new Map([['one::all', null]]))
    assert.deepEqual([...second.view().saved.keys()], ['two::all', 'three::all'])
    assert.ok(first.view().listed!.has('one::all'), 'A row that was just unchecked stays listed')
  } finally {
    first.stop()
    second.stop()
  }
  second.session.save(new Map([['two::all', null]]))
  first.session.save(planOf('four'))
  assert.deepEqual([...first.view().saved.keys()], ['three::all', 'four::all'], 'A tab that heard nothing reads first')
})

test('a plan saved under a season’s best group is read under the season alone', () => {
  const storage = browserStorage()
  const plans = storage.forTab()
  const pick = { identity: 'release', label: 'Show' }
  const parts = '["Cour 2",[13,14]]'
  const saved = [
    'Sonarr:42:1:SubsPlease::all',
    'Sonarr@uhd4k:42:1:Knights + iAHD::Cour 1',
    `Sonarr:42:2:SubsPlease::${parts}`,
    'Show::all',
  ]
  plans.write(new Map(saved.map(id => [id, pick])))
  const read = plans.read()
  assert.deepEqual(
    [...read.keys()],
    ['Sonarr:42:1::all', 'Sonarr@uhd4k:42:1::Cour 1', `Sonarr:42:2::${parts}`, 'Show::all'],
  )
  plans.write(read)
  assert.deepEqual([...plans.read().keys()], [...read.keys()], 'A plan saved again reads the same')
})

const seasonRelease = (releaseGroup: string, wanted?: number[]) => ({
  kind: 'best',
  releaseGroup,
  tracker: 'Nyaa',
  info_hashes: ['a'.repeat(40)],
  torrent_available: true,
  episode_selection: wanted && { covered: wanted, held: [], target: wanted, wanted },
})
const covering = (...releases: ReturnType<typeof seasonRelease>[]): BulkReviewSnapshot => {
  const all = [
    librarySeason({ key: 'Sonarr:42:1:Best', status: 'upgrade', upgrade_available: true, releases } as SeasonFields),
  ]
  return { filtered: all, all, counts: { filtered: 1, all: 1 }, description: '' }
}
const [season, episodes] = ['Sonarr:42:1::all', 'Sonarr:42:1::["",[1,2]]']
const pickIds = (picks: PlanPicks | undefined) => [...(picks ?? [])].map(([id]) => id)

test('a pick follows its release to the row that offers it, in the plan and out of it once sent', async () => {
  const whole = covering(seasonRelease('Planned'))
  const split = covering(seasonRelease('Planned', [1, 2]))
  const picked = planRows(whole.all[0])[0]
  const pick = planPick(whole.all[0], picked, picked.options[0])
  const browser = browserStorage()
  const t = tab(browser.stored, browser.forTab())
  const other = tab(browser.stored, browser.forTab())
  try {
    other.session.refresh(whole)
    t.session.refresh(whole)
    t.session.save(new Map([[season, pick]]))
    t.session.open('start', whole)
    t.session.refresh(split)
    assert.deepEqual(
      [pickIds(t.view().saved), pickIds(t.view().picks), pickIds(t.view().listed)],
      [[episodes], [episodes], [episodes]],
    )
    assert.deepEqual(
      pickIds(other.view().saved),
      [season],
      'A tab that still shows the earlier scan keeps the row it shows',
    )

    t.session.save(new Map([[episodes, { ...pick, protocol: 'usenet' }]]))
    assert.deepEqual(pickIds(other.view().saved), [season])
    assert.equal(other.view().saved.get(season)?.protocol, 'usenet')

    t.jobs.current = job('job-1', { pending: [unit('a')] })
    let accept = () => {}
    t.answerStart(() => new Promise(resolve => (accept = () => resolve({ job_id: 'job-1' }))))
    const started = t.session.start('plan-1', {}, [episodes])
    t.session.refresh(whole)
    assert.deepEqual(
      [pickIds(t.view().saved), pickIds(t.view().picks)],
      [[season], [episodes]],
      'A started batch keeps its rows',
    )
    accept()
    await settle()
    await settle()
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
    assert.deepEqual([pickIds(t.view().saved), pickIds(other.view().saved)], [[], []])
  } finally {
    t.stop()
    other.stop()
  }
})

test('an open plan shows results that arrived while a batch was refused, with the picks that name their rows', async () => {
  const whole = covering(seasonRelease('Planned'))
  const split = covering(seasonRelease('Planned', [1, 2]))
  const picked = planRows(whole.all[0])[0]
  const t = tab()
  try {
    t.session.refresh(whole)
    t.session.save(new Map([[season, planPick(whole.all[0], picked, picked.options[0])]]))
    t.session.open('start', whole)
    let refuse = () => {}
    t.answerStart(() => new Promise((_, reject) => (refuse = () => reject(new Error('Settings changed')))))
    const started = t.session.start('plan-1', {}, [season])
    t.session.refresh(split)
    assert.deepEqual([t.view().library, pickIds(t.view().picks)], [whole.all, [season]])
    refuse()
    await started
    assert.deepEqual([t.view().library, pickIds(t.view().picks)], [split.all, [episodes]])
  } finally {
    t.stop()
  }
})

test('storage is isolated by account, and an unreadable plan is empty', () => {
  const stored = new Map<string, string>()
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  }
  const plans = browserPlanStorage('Tester', storage)
  plans.write(planOf('Show'))
  assert.equal(plans.read().size, 1)
  assert.equal(browserPlanStorage('Other', storage).read().size, 0)
  const key = [...stored.keys()][0]
  for (const invalid of [
    'invalid',
    '{}',
    '[["id",null]]',
    '[["id",{"label":"show","identity":1}]]',
    '[["id",{"label":"show","identity":"a","cuts":"b"}]]',
  ]) {
    stored.set(key, invalid)
    assert.equal(plans.read().size, 0)
  }
})

test('a storage failure keeps the draft usable and warns once until a save succeeds', () => {
  const stored = new Map<string, string>()
  const t = tab(stored)
  try {
    const picks = new Map([['Show::all', { identity: 'release', label: 'Show' }]])
    const write = stored.set.bind(stored)
    stored.set = () => {
      throw new Error('Storage unavailable')
    }
    t.session.save(picks)
    t.session.save(picks)
    assert.deepEqual(t.view().saved, picks)
    assert.equal(t.toasts.length, 1)
    assert.match(t.toasts[0], /lost on refresh/)
    stored.set = write
    t.session.save(picks)
    const reloaded = tab(stored)
    assert.deepEqual(reloaded.view().saved, picks)
    reloaded.stop()
  } finally {
    t.stop()
  }
})

test('saved picks survive closing the plan and an accepted job keeps its review snapshot', async () => {
  const t = tab()
  try {
    const saved = new Map([['Show::all', { identity: 'release', label: 'Show' }]])
    t.session.save(saved)
    t.session.open('start', SNAPSHOT)
    assert.equal(t.view().scope, 'saved')
    t.session.close()
    assert.deepEqual(t.view().saved, saved)
    const { started } = await startBatch(t)
    assert.equal(t.view().saved.size, 0)
    assert.deepEqual(t.view().picks, saved)
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
  } finally {
    t.stop()
  }
})

test('a batch with failures says what was sent and what failed', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, added: [unit('a')], failures: [failure('b')] }))
    await started
    assert.deepEqual(t.toasts, ['info: Sent 1 download; 1 failed: b — b timed out'])
  } finally {
    t.stop()
  }
})

test('a batch counts the downloads a client already had apart from those it sent', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, added: [unit('a')], existing: [unit('b'), unit('c')] }))
    await started
    assert.deepEqual(t.toasts, ['success: Sent 1 download; 2 already in qBittorrent'])
  } finally {
    t.stop()
  }
})

test('a batch a client already had all of says nothing new was sent', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, existing: [unit('a'), unit('b')] }))
    await started
    assert.deepEqual(t.toasts, ['info: Nothing new was sent; 2 already in qBittorrent'])
  } finally {
    t.stop()
  }
})

test('a batch that sent some, found some in the client and failed on others names all three and why they failed', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(
      job('job-1', { finished: true, added: [unit('a')], existing: [unit('b'), unit('c')], failures: [failure('d')] }),
    )
    await started
    assert.deepEqual(t.toasts, ['info: Sent 1 download; 2 already in qBittorrent; 1 failed: d — d timed out'])
  } finally {
    t.stop()
  }
})

test('a batch that sent nothing says so beside what the client had and what failed', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, existing: [unit('a')], failures: [failure('b')] }))
    await started
    assert.deepEqual(t.toasts, ['error: Nothing new was sent; 1 already in qBittorrent; 1 failed: b — b timed out'])
  } finally {
    t.stop()
  }
})

test('a batch with nothing new says the client already has the releases', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true }))
    await started
    assert.deepEqual(t.toasts, ['info: Selected releases are already in the download client or no longer upgradable'])
  } finally {
    t.stop()
  }
})

test('a batch where every download failed says which could not be added', async () => {
  const t = tab()
  try {
    const { started } = await startBatch(t)
    await t.finish(job('job-1', { finished: true, failures: [failure('a'), failure('b')] }))
    await started
    assert.deepEqual(t.toasts, ['error: 2 downloads could not be added: a — a timed out; b — b timed out'])
  } finally {
    t.stop()
  }
})

test('a batch the server refuses to start says so, and the banner shows the error', async () => {
  const t = tab()
  t.answerStart(async () => {
    throw new Error('Plan expired')
  })
  try {
    await settle()
    t.session.open('start', SNAPSHOT)
    await t.session.start('plan-1', {}, [])
    assert.deepEqual(t.toasts, ['error: Download failed: Plan expired'])
    assert.equal(t.operation.getSnapshot().operation?.phase, 'error')
    assert.equal(t.operation.getSnapshot().reviewAvailable, true, 'The review can be reopened from the banner')
    assert.deepEqual([t.view().busy, t.view().reviewing, t.view().locked], [null, 'start', false])
    assert.equal(t.counts.invalidated, 0)
  } finally {
    t.stop()
  }
})

test('Review batch opens the plan of a batch that did not start on the library as it is now', async () => {
  const t = tab()
  t.answerStart(async () => {
    throw new Error('Settings changed after this review')
  })
  try {
    await settle()
    t.session.save(planOf('one'))
    t.session.open('start', SNAPSHOT)
    await t.session.start('plan-1', {}, ['one::all'])
    t.session.setScope('all')
    t.session.close()
    t.operation.requestReview()
    assert.equal(t.view().scope, 'all', 'Nothing changed, so the plan opens as it was left')

    t.session.close()
    t.session.save(planOf('two'))
    assert.equal(t.operation.getSnapshot().reviewAvailable, true, 'The banner still offers Review batch')
    t.operation.requestReview()
    const { reviewing, scope, results, library, picks, listed } = t.view()
    assert.deepEqual([reviewing, scope], ['start', 'saved'])
    assert.deepEqual([results, library], [SNAPSHOT.all, SNAPSHOT.all])
    assert.deepEqual([...picks.keys()], ['one::all', 'two::all'])
    assert.deepEqual([...listed!.keys()], ['one::all', 'two::all'])

    t.session.close()
    const rescanned = { ...SNAPSHOT, all: [result('one'), result('two')] }
    t.session.refresh(rescanned)
    t.operation.requestReview()
    assert.equal(t.view().library, rescanned.all, 'Results that arrived while the plan was closed are the ones shown')
  } finally {
    t.stop()
  }
})

test('a batch whose review expired is checked again and sent, unless what it downloads changed', async () => {
  const t = tab()
  const answers: (() => Promise<{ job_id: string }>)[] = []
  t.answerStart(() => answers.shift()!())
  const expire = async () => {
    throw new ExpiredReview('This review has expired')
  }
  try {
    await settle()
    t.session.open('start', SNAPSHOT)
    answers.push(expire)
    await t.session.start('old', {}, [], async () => null)
    assert.match(t.toasts.at(-1)!, /^error: Download failed: what this plan would download changed/)
    assert.equal(t.requests.length, 1)

    answers.push(expire, async () => ({ job_id: 'job-1' }))
    t.jobs.current = job('job-1', { pending: [unit('a')] })
    const started = t.session.start('old', { disk_space: true }, [], async () => 'renewed')
    await settle()
    await settle()
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
    assert.deepEqual(t.requests.slice(1), [
      ['start', 'old', { disk_space: true }],
      ['start', 'renewed', { disk_space: true }],
    ])
    assert.equal(t.toasts.at(-1), 'success: Sent 1 download')
  } finally {
    t.stop()
  }
})

test('an open plan follows new results until its batch starts', async () => {
  const t = tab()
  const newer = { ...SNAPSHOT, filtered: [result('four')] }
  try {
    await settle()
    t.session.refresh(newer)
    assert.deepEqual(t.view().results, [], 'A plan that is not open has nothing to refresh')
    t.session.open('start', SNAPSHOT)
    t.session.refresh(newer)
    assert.equal(t.view().results, newer.filtered)
    const { started } = await startBatch(t)
    t.session.refresh(newer)
    assert.equal(t.view().results, SNAPSHOT.filtered)
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
  } finally {
    t.stop()
  }
})

test('a cancellation that left downloads behind keeps its review open; one that removed them all closes it', async () => {
  const t = tab()
  const removed = { record_id: 'r1', client: 'qbittorrent' as const }
  try {
    await settle()
    t.session.open('cancel', SNAPSHOT)
    t.answerCancel(async () => ({
      ok: true,
      removed: [removed],
      failures: [{ record_id: 'r2', client: 'qbittorrent', label: 'Show', error: 'Not found' }],
    }))
    const cancelling = t.session.cancel(['r1', 'r2'], true)
    assert.equal(t.view().busy, 'cancel')
    await cancelling
    assert.deepEqual(t.requests, [['cancel', ['r1', 'r2'], true]])
    assert.deepEqual(t.toasts, ['info: Cancelled 1 download; downloaded files were deleted; 1 could not be removed'])
    assert.equal(t.view().reviewing, 'cancel', 'The review stays open on what could not be removed')
    assert.equal(t.operation.getSnapshot().operation?.message, 'Removed 1 download; files deleted')
    assert.equal(t.counts.invalidated, 1)

    t.answerCancel(async () => ({ ok: true, removed: [{ ...removed, record_id: 'r2' }], failures: [] }))
    await t.session.cancel(['r2'], false)
    assert.equal(t.toasts.at(-1), 'success: Cancelled 1 download; files were kept')
    assert.equal(t.view().reviewing, null)
  } finally {
    t.stop()
  }
})

test('one bulk action runs at a time, and none starts while a bulk operation runs elsewhere', async () => {
  const t = tab()
  try {
    await settle()
    assert.equal(t.view().locked, false)
    const { started } = await startBatch(t)
    assert.equal(t.view().locked, true)
    await t.session.cancel(['r1'], false)
    await t.session.start('plan-2', {}, [])
    assert.equal(t.requests.length, 1, 'Nothing else is sent while the batch is being sent')
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
    assert.equal(t.view().locked, false)

    t.operation.downloadStarting()
    assert.equal(t.view().locked, true)
    await t.session.cancel(['r1'], false)
    assert.equal(t.requests.length, 1)
  } finally {
    t.stop()
  }
})

test('switching library views resumes the same draft or submitted plan', async () => {
  const t = tab()
  try {
    t.session.open('start', SNAPSHOT)
    t.session.setScope('all')
    t.session.close()
    t.session.open('start', SNAPSHOT)
    assert.equal(t.view().scope, 'all')
    t.session.close()
    t.session.open('start', { ...SNAPSHOT })
    assert.equal(t.view().scope, 'filtered')
    const { started } = await startBatch(t)
    t.session.close()
    t.session.open('start', { ...SNAPSHOT, filtered: [] })
    assert.equal(t.view().results, SNAPSHOT.filtered)
    assert.equal(t.session.submission.get().job?.id, 'job-1')
    assert.equal(t.view().scopeLocked, true)
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
  } finally {
    t.stop()
  }
})

test('the review covers the results of its scope, which no longer changes once a batch starts', async () => {
  const t = tab()
  try {
    await settle()
    t.session.open('start', SNAPSHOT)
    const opened = t.view()
    assert.deepEqual(
      [opened.scope, opened.results, opened.counts, opened.description],
      ['filtered', SNAPSHOT.filtered, SNAPSHOT.counts, 'Search: one'],
    )
    t.session.setScope('all')
    assert.equal(t.view().results, SNAPSHOT.all)

    const { started } = await startBatch(t)
    assert.deepEqual(
      [t.view().scope, t.view().scopeLocked],
      ['filtered', true],
      'Opening starts over in the page scope',
    )
    t.session.setScope('all')
    assert.equal(t.view().scope, 'filtered')
    await t.finish(job('job-1', { finished: true, added: [unit('a')] }))
    await started
    t.session.setScope('all')
    assert.equal(t.view().scope, 'filtered', 'The finished batch keeps its scope')

    t.session.open('start', SNAPSHOT)
    assert.equal(t.view().scopeLocked, false, 'A new review can choose its scope again')
  } finally {
    t.stop()
  }
})

test('the review reads the batch it started as it is started, runs and finishes', async () => {
  const t = tab()
  const seen: string[] = []
  const stopReading = t.session.submission.subscribe(() => {
    const { job: current, busy } = t.session.submission.get()
    seen.push(`${busy ? 'starting' : 'idle'}:${current ? `${current.id}:${current.finished}` : 'none'}`)
  })
  try {
    const { started } = await startBatch(t)
    t.session.close()
    await t.finish(job('job-1', { finished: true, added: [unit('a'), unit('b')] }))
    await started
    assert.deepEqual(seen, ['starting:none', 'starting:job-1:false', 'starting:job-1:true', 'idle:job-1:true'])

    t.operation.requestReview()
    assert.equal(t.view().reviewing, 'start')
    assert.equal(t.session.submission.get().job?.finished, true)

    t.session.open('start', SNAPSHOT)
    assert.deepEqual(t.session.submission.get(), { job: null, busy: false }, 'A new review starts with no batch')
  } finally {
    stopReading()
    t.stop()
  }
})
