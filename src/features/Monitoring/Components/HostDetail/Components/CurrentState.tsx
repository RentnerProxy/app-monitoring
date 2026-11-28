import type { PolicyView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import AvailabilityBadge from '../../AvailabilityBadge.tsx'

export default function CurrentState({ policy }: { readonly policy: PolicyView | null }) {
    const { t, formatDateTime } = useMonitoringContext()
    return (
        <dl
            aria-label={t('monitoring.currentState')}
            className="m-0 grid gap-3 rounded-xl border border-line bg-surface-raised p-3 text-sm sm:grid-cols-4"
        >
            <div className="grid content-start gap-1">
                <dt className="text-xs text-muted">{t('hostMonitoring.status')}</dt>
                <dd className="m-0">
                    <AvailabilityBadge availability={policy?.availability ?? 'disabled'} />
                </dd>
            </div>
            <div className="grid content-start gap-1">
                <dt className="text-xs text-muted">{t('hostMonitoring.checkedAt')}</dt>
                <dd className="m-0">
                    {policy?.lastCheckedAt ? (
                        <time dateTime={policy.lastCheckedAt.toISOString()}>
                            {formatDateTime(policy.lastCheckedAt)}
                        </time>
                    ) : (
                        t('monitoring.never')
                    )}
                </dd>
            </div>
            <div className="grid content-start gap-1">
                <dt className="text-xs text-muted">{t('hostMonitoring.nextCheckAt')}</dt>
                <dd className="m-0">
                    {policy?.nextCheckAt ? (
                        <time dateTime={policy.nextCheckAt.toISOString()}>
                            {formatDateTime(policy.nextCheckAt)}
                        </time>
                    ) : (
                        '—'
                    )}
                </dd>
            </div>
            <div className="grid content-start gap-1">
                <dt className="text-xs text-muted">{t('hostMonitoring.outcome')}</dt>
                <dd className="m-0">
                    {policy?.lastCode ? t(`hostMonitoring.codes.${policy.lastCode}`) : '—'}
                    {policy?.lastHttpStatus !== null && policy?.lastHttpStatus !== undefined ? (
                        <span className="ml-1 font-mono text-muted">· {policy.lastHttpStatus}</span>
                    ) : null}
                    {policy?.lastDurationMs !== null && policy?.lastDurationMs !== undefined ? (
                        <span className="ml-1 font-mono text-muted">
                            · {policy.lastDurationMs} ms
                        </span>
                    ) : null}
                </dd>
            </div>
        </dl>
    )
}
