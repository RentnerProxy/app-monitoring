import { useId } from 'react'

import type { OutageView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'

export default function OutagesList({ outages }: { readonly outages: readonly OutageView[] }) {
    const { t, formatDateTime } = useMonitoringContext()
    const id = useId()
    const time = (value: Date | null) =>
        value ? <time dateTime={value.toISOString()}>{formatDateTime(value)}</time> : '—'
    return (
        <section aria-labelledby={id} className="grid min-w-0 gap-2">
            <h2 id={id} className="m-0 text-sm font-bold">
                {t('hostMonitoring.incidents')}
            </h2>
            {outages.length === 0 ? (
                <p className="m-0 text-sm text-muted">{t('hostMonitoring.noIncidents')}</p>
            ) : (
                <ul className="m-0 grid list-none gap-2 p-0">
                    {outages.map((outage) => (
                        <li
                            key={outage.id}
                            className={`grid gap-2 rounded-xl border p-3 text-sm ${outage.closedReason === null ? 'border-danger/40 bg-danger-bg' : 'border-line bg-surface-raised'}`}
                        >
                            {outage.closedReason === null ? (
                                <span className="w-fit rounded-full border border-danger/30 px-2 py-0.5 text-xs font-bold text-danger">
                                    {t('hostMonitoring.openIncident')}
                                </span>
                            ) : null}
                            <dl className="m-0 grid gap-x-4 gap-y-1 sm:grid-cols-3">
                                <div>
                                    <dt className="text-xs text-muted">
                                        {t('hostMonitoring.startedAt')}
                                    </dt>
                                    <dd className="m-0">{time(outage.startedAt)}</dd>
                                </div>
                                <div>
                                    <dt className="text-xs text-muted">
                                        {t('hostMonitoring.detectedAt')}
                                    </dt>
                                    <dd className="m-0">{time(outage.detectedAt)}</dd>
                                </div>
                                <div>
                                    <dt className="text-xs text-muted">
                                        {t('hostMonitoring.recoveryStartedAt')}
                                    </dt>
                                    <dd className="m-0">{time(outage.recoveryStartedAt)}</dd>
                                </div>
                                <div>
                                    <dt className="text-xs text-muted">
                                        {t('hostMonitoring.recoveredAt')}
                                    </dt>
                                    <dd className="m-0">{time(outage.recoveredAt)}</dd>
                                </div>
                                <div>
                                    <dt className="text-xs text-muted">
                                        {t('monitoring.failureCode')}
                                    </dt>
                                    <dd className="m-0">
                                        {t(`hostMonitoring.codes.${outage.failureCode}`)}
                                    </dd>
                                </div>
                                <div>
                                    <dt className="text-xs text-muted">
                                        {t('hostMonitoring.closedReason')}
                                    </dt>
                                    <dd className="m-0">
                                        {outage.closedReason === null
                                            ? '—'
                                            : t(`hostMonitoring.closures.${outage.closedReason}`)}
                                        {outage.closedAt ? (
                                            <span className="ml-1 text-muted">
                                                · {time(outage.closedAt)}
                                            </span>
                                        ) : null}
                                    </dd>
                                </div>
                            </dl>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    )
}
