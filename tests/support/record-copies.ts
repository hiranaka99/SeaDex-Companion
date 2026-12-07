import type { TestContext } from 'node:test'

/**
 * Counts the Usenet search records copied with `structuredClone` from now until the test ends. Status and
 * availability reads should copy none: they read the stored records in place.
 */
export function countRecordCopies(t: TestContext): () => number {
  let copies = 0
  const clone = globalThis.structuredClone
  t.mock.method(globalThis, 'structuredClone', (value: unknown, options?: StructuredSerializeOptions) => {
    if (value && typeof value === 'object' && 'source_id' in value && 'candidates' in value) copies++
    return clone(value, options)
  })
  return () => copies
}
