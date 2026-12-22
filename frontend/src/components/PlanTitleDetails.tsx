import { useEffect } from 'react'
import type { Config, GroupedCard } from '../types'
import { useTitleDetails } from '../useTitleDetails'

interface Props {
  group: GroupedCard
  config: Config | null
  onClosed: () => void
}

/** The Details dialog of a title chosen in the upgrade plan, where no card is mounted to open it. */
export default function PlanTitleDetails({ group, config, onClosed }: Props) {
  const { open, dialogs } = useTitleDetails(group, config, { active: true, onClosed })
  useEffect(() => open(null), [open])
  return dialogs
}
