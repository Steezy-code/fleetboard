import { TESTED, versionState } from '@shared/capabilities'
import { useApp } from '../state/store'

/** Shown where a CLI's prompts are read or answered, when it is newer than the screens Fleetboard was checked against. */
export function VersionChip({ agentId }: { agentId: string }) {
  const version = useApp((s) => s.agents.find((a) => a.id === agentId)?.version)
  if (versionState(agentId, version ?? null) !== 'newer') return null
  return (
    <span className="pill untested" title={`Fleetboard was checked against ${TESTED[agentId]}. Read the terminal before approving.`}>
      Newer than tested
    </span>
  )
}
