import { randomUUID } from 'node:crypto'
import type { DownloadProtocol, DownloadSelection, ReviewKind } from '../shared/download-contracts.js'

/**
 * Server-side submission plans. The browser keeps only selections and a plan ID;
 * units, destinations and acknowledgements are recomputed from current state at
 * acceptance. Plans are memory-only on purpose — a restart expires unsubmitted
 * reviews, and nothing here may contain keys or authenticated NZB URLs.
 */
export interface StoredPlanSelection extends DownloadSelection {
  protocol: DownloadProtocol
}

export interface StoredPlan {
  id: string
  expires_at: number
  config_generation: number
  kind: ReviewKind
  selections: StoredPlanSelection[]
}

const PLAN_TTL_MS = 15 * 60_000
const PLAN_LIMIT = 64

const plans = new Map<string, StoredPlan>()

export function putPlan(input: Omit<StoredPlan, 'id' | 'expires_at'>): StoredPlan {
  const now = Date.now()
  for (const [id, plan] of plans) if (plan.expires_at <= now) plans.delete(id)
  while (plans.size >= PLAN_LIMIT) plans.delete(plans.keys().next().value as string)
  const plan: StoredPlan = { ...input, id: randomUUID(), expires_at: now + PLAN_TTL_MS }
  plans.set(plan.id, plan)
  return plan
}

export function consumePlan(id: string): StoredPlan | null {
  const plan = plans.get(id)
  plans.delete(id)
  return plan && plan.expires_at > Date.now() ? plan : null
}

export function invalidatePlans(): void {
  plans.clear()
}
