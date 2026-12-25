import { useEffect } from 'react'
import { Gauge } from 'lucide-react'
import { healthText, useHealth, watchHealth } from '../lib/health'

const ADVICE = 'Fleetboard is behind. Fewer visible consoles or a smaller board will help.'

/** Shown only while Fleetboard itself is slow (lib/health.ts). */
export function HealthChip() {
  const slow = useHealth((s) => s.slow)
  useEffect(watchHealth, [])
  return (
    <>
      {/* always there, or its first words would not be read; without the figure, or each new one would be read too */}
      <span className="sr-only" role="status">
        {slow && `Slow ${slow.what}. ${ADVICE}`}
      </span>
      {slow && (
        <span className="needs-badge no-drag" style={{ cursor: 'default', fontVariantNumeric: 'tabular-nums' }} title={ADVICE}>
          <Gauge size={12} /> {healthText(slow)}
        </span>
      )}
    </>
  )
}
