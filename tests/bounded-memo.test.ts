import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boundedMemo } from '../shared/bounded-memo.js'

test('a zero limit computes every reading afresh', () => {
  const read = boundedMemo(0, (key: string) => ({ key }))
  assert.notEqual(read('same'), read('same'))
})

test('reading an older entry keeps it through the next eviction', () => {
  const read = boundedMemo(3, (key: string) => ({ key }))
  const first = read('first')
  const second = read('second')
  const third = read('third')
  assert.equal(read('second'), second)
  assert.equal(read('first'), first)
  assert.equal(read('first'), first)
  read('fourth')
  assert.equal(read('second'), second)
  assert.notEqual(read('third'), third)
  assert.notEqual(read('first'), first)
  assert.equal(read('second'), second)
})

test('a single slot remembers even an undefined value until another key replaces it', () => {
  const computed: string[] = []
  const read = boundedMemo(1, (key: string) => {
    computed.push(key)
    return undefined
  })
  for (const key of ['a', 'a', 'b', 'b', 'a']) read(key)
  assert.deepEqual(computed, ['a', 'b', 'a'])
})
