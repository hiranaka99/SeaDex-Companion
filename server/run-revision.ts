import { randomUUID } from 'node:crypto'

const bootId = randomUUID()

export interface RunRevision {
  bump(): void
  current(): string
}

export function runRevision(bumped?: () => void): RunRevision {
  let count = 0
  return {
    bump: () => {
      count += 1
      bumped?.()
    },
    current: () => `${bootId}:${count}`,
  }
}
