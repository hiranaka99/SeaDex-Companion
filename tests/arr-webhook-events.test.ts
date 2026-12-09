import assert from 'node:assert/strict'
import { test } from 'node:test'
import { arrWebhookEvent } from '../server/arr-webhook-events.js'

test('webhook events are classified by source, ignoring case', () => {
  assert.deepEqual(arrWebhookEvent('sonarr', 'SeriesAdd'), { source: 'sonarr', kind: 'add', name: 'SeriesAdd' })
  assert.equal(arrWebhookEvent('radarr', 'MovieAdded').kind, 'add')
  assert.equal(arrWebhookEvent('sonarr', 'MovieAdded').kind, 'other', "another source's add event")
  assert.equal(arrWebhookEvent('sonarr', 'Download').kind, 'import')
  assert.equal(arrWebhookEvent('sonarr', 'ImportComplete').kind, 'import')
  assert.equal(arrWebhookEvent('radarr', 'download').kind, 'import')
  assert.equal(arrWebhookEvent('radarr', 'ImportComplete').kind, 'other')
  assert.equal(arrWebhookEvent('sonarr', 'ManualInteractionRequired').kind, 'attention')
  assert.equal(arrWebhookEvent('radarr', 'ManualInteractionRequired').kind, 'attention')
  assert.equal(arrWebhookEvent('radarr', 'Grab').kind, 'other')
  assert.equal(arrWebhookEvent('sonarr', undefined).kind, 'other')
})
