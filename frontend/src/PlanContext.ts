import { createContext } from 'react'
import type { PlanChanges, PlanPicks } from './upgrade-plan'

export const PlanContext = createContext<{
  saved: PlanPicks
  save: (changes: PlanChanges) => void
  locked: boolean
} | null>(null)
