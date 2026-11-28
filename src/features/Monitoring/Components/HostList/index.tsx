import { useMonitoringContext } from '../../Hooks/useMonitoringContext.ts'
import AvailabilityBadge from '../AvailabilityBadge.tsx'
import { useHostListLogic } from './Hooks/useHostListLogic.ts'
import type { HostListProps } from './Types/host-list.types.ts'

export default function HostList({ onOpenHost }: HostListProps) {
    const { state } = useHostListLogic()
    const { t, formatDateTime } = useMonitoringContext()
    return (
        <section aria-labelledby="monitoring-title" className="grid min-w-0 gap-3">
            <h1 id="monitoring-title" className="m-0 text-xl font-bold">
                {state.title}
            </h1>
            {state.summary ? <p className="m-0 text-sm text-muted">{state.summary}</p> : null}
            <output aria-live="polite" className="text-sm text-muted empty:hidden">
                {state.status}
            </output>
            {state.hosts.length > 0 ? (
                <div className="overflow-x-auto rounded-xl border border-line">
                    <table className="w-full min-w-[36rem] border-collapse text-sm">
                        <caption className="sr-only">{state.title}</caption>
                        <thead className="bg-surface-raised text-left text-xs text-muted">
                            <tr>
                                <th scope="col" className="px-3 py-2">
                                    {t('monitoring.host')}
                                </th>
                                <th scope="col" className="px-3 py-2">
                                    {t('hostMonitoring.column')}
                                </th>
                                <th scope="col" className="px-3 py-2">
                                    {t('hostMonitoring.duration')}
                                </th>
                                <th scope="col" className="px-3 py-2">
                                    {t('hostMonitoring.checkedAt')}
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {state.hosts.map((host) => (
                                <tr key={host.hostId} className="border-t border-line">
                                    <th scope="row" className="px-3 py-2 text-left font-medium">
                                        <button
                                            type="button"
                                            aria-label={t('hostMonitoring.open', {
                                                name: host.hostname,
                                            })}
                                            onClick={() => onOpenHost(host.hostId)}
                                            className="cursor-pointer text-left break-all text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                                        >
                                            {host.hostname}
                                        </button>
                                    </th>
                                    <td className="px-3 py-2">
                                        <AvailabilityBadge availability={host.availability} />
                                    </td>
                                    <td className="px-3 py-2 font-mono">
                                        {host.lastHttpStatus !== null &&
                                        host.lastDurationMs !== null
                                            ? `${host.lastDurationMs} ms`
                                            : '–'}
                                    </td>
                                    <td className="px-3 py-2">
                                        {host.lastCheckedAt
                                            ? formatDateTime(new Date(host.lastCheckedAt))
                                            : t('monitoring.never')}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : state.empty ? (
                <p className="m-0 text-sm">{t('monitoring.hostsEmpty')}</p>
            ) : null}
        </section>
    )
}
