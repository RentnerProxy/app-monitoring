import { useMonitoringContext } from '../Hooks/useMonitoringContext.ts'
import type { AvailabilityBadgeProps } from '../Types/components.types.ts'

export default function AvailabilityBadge({ availability }: AvailabilityBadgeProps) {
    const { t } = useMonitoringContext()
    return (
        <span
            data-state={availability}
            className={`inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-bold whitespace-nowrap ${availability === 'healthy' ? 'border-success/30 bg-success-bg text-success' : availability === 'unhealthy' ? 'border-danger/30 bg-danger-bg text-danger' : availability === 'stale' || availability === 'domain_removed' ? 'border-warning/40 bg-surface-raised text-warning' : 'border-line bg-surface-raised text-muted'}`}
        >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
            {t(`hostMonitoring.states.${availability}`)}
        </span>
    )
}
