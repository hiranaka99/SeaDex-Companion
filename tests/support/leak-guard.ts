// Loaded before every test file (`--import` in `tests/run-tests.mjs`). All test files share one process, so a live-change
// listener a test leaves registered (an event hub it never closed) goes on reading state, starting timers and sending
// events during the tests after it, which then fail for reasons of their own. This fails the test that left it instead.
import { beforeEach } from 'node:test'
import { liveChangeListenerCount } from '../../server/live-changes.js'

beforeEach(t => {
  if (!('after' in t)) return
  const before = liveChangeListenerCount()
  t.after(() =>
    t.after(() => {
      const left = liveChangeListenerCount() - before
      if (left > 0)
        throw new Error(
          `The test left ${left} live-change listener(s) registered. Close every event hub it makes (hub.close()) ` +
            'and call the function onLiveChange returns.',
        )
    }),
  )
})
