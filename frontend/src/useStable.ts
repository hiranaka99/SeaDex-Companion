import { useCallback, useRef } from 'react'

/**
 * A function that keeps its identity across renders and always calls the latest `fn`, so a memoized child given it
 * as a handler is not re-rendered when only the state the handler reads has changed.
 */
export function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(fn)
  latest.current = fn
  return useCallback((...args: Args) => latest.current(...args), [])
}

const shallowEqual = (left: object, right: object): boolean => {
  const leftEntries = Object.entries(left)
  if (leftEntries.length !== Object.keys(right).length) return false
  return leftEntries.every(([key, value]) => key in right && Object.is(value, (right as Record<string, unknown>)[key]))
}

/** `value`, or the object returned last time while every property of it is still the same. */
export function useShallowStable<T extends object>(value: T): T {
  const kept = useRef(value)
  if (kept.current !== value && !shallowEqual(kept.current, value)) kept.current = value
  return kept.current
}
