import type { TestContext } from 'node:test'

export function countRecordCopies(t: TestContext): () => number {
  let copies = 0
  const clone = globalThis.structuredClone
  t.mock.method(globalThis, 'structuredClone', (value: unknown, options?: StructuredSerializeOptions) => {
    if (value && typeof value === 'object' && 'source_id' in value && 'candidates' in value) copies++
    return clone(value, options)
  })
  return () => copies
}
