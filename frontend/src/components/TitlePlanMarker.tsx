import { memo, useContext } from 'react'
import { PlanContext } from '../PlanContext'
import type { ResultItem } from '../types'
import { plannedUpgrades } from '../upgrade-plan'
import Icon from './Icons'

export default memo(function TitlePlanMarker({ seasons }: { seasons: readonly ResultItem[] }) {
  const plan = useContext(PlanContext)
  const planned = plan ? plannedUpgrades(seasons, plan.saved) : 0
  if (!planned) return null
  return (
    <span className="title-plan inline-flex items-center gap-1.5 px-1.5 text-xs font-semibold text-muted">
      <Icon name="check" size={15} className="text-accent-bright" />
      {planned > 1 ? `${planned} in plan` : 'In plan'}
    </span>
  )
})
