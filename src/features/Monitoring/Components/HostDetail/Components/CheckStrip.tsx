import { useId } from 'react'

import type { CheckSlot, SampleView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import AvailabilityBadge from '../../AvailabilityBadge.tsx'
import { useCheckStripLogic } from '../Hooks/useCheckStripLogic.ts'

export default function CheckStrip({
    slots,
}: {
    readonly slots: readonly CheckSlot<SampleView>[]
}) {
    const { t, formatDateTime } = useMonitoringContext()
    const { state, handler } = useCheckStripLogic()
    const id = useId()
    return (
        <ol
            aria-label={t('hostMonitoring.observations')}
            className="m-0 flex min-w-0 list-none gap-0.5 p-0 sm:gap-1"
        >
            {slots.map(({ id: slotId, sample }, index) => (
                <li key={slotId} className="group relative min-w-0 flex-1">
                    {sample ? (
                        <>
                            <button
                                type="button"
                                aria-label={`${formatDateTime(sample.checkedAt)} · ${t(`hostMonitoring.states.${sample.status}`)}`}
                                aria-describedby={`${id}-${index}`}
                                data-status={sample.status}
                                onMouseEnter={handler.handleReveal}
                                onFocus={handler.handleReveal}
                                className={`block h-7 w-full cursor-default rounded-sm border-0 p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${sample.status === 'healthy' ? 'bg-success' : sample.status === 'unhealthy' ? 'bg-danger' : 'bg-line-strong'}`}
                            />
                            {/* The padding bridges trigger and tooltip, so the pointer can move onto it. */}
                            <div
                                className={`absolute bottom-full z-20 hidden pb-2 ${state.dismissed ? '' : 'group-focus-within:block group-hover:block'} ${index < slots.length / 4 ? 'left-0' : index >= (slots.length * 3) / 4 ? 'right-0' : 'left-1/2 -translate-x-1/2'}`}
                            >
                                <div
                                    role="tooltip"
                                    id={`${id}-${index}`}
                                    className="grid w-max max-w-64 gap-2 rounded-xl border border-line-strong bg-surface-raised p-3 text-left text-xs text-ink shadow-lg"
                                >
                                    <time dateTime={sample.checkedAt.toISOString()}>
                                        {formatDateTime(sample.checkedAt)}
                                    </time>
                                    <AvailabilityBadge availability={sample.status} />
                                    <dl className="m-0 grid grid-cols-[auto_auto] gap-x-4 gap-y-1">
                                        <dt className="text-muted">
                                            {t('hostMonitoring.duration')}
                                        </dt>
                                        <dd className="m-0 text-right font-mono">
                                            {sample.durationMs === null
                                                ? '—'
                                                : `${sample.durationMs} ms`}
                                        </dd>
                                        <dt className="text-muted">
                                            {t('hostMonitoring.httpStatus')}
                                        </dt>
                                        <dd className="m-0 text-right font-mono">
                                            {sample.httpStatus ?? '—'}
                                        </dd>
                                    </dl>
                                    <span>{t(`hostMonitoring.codes.${sample.code}`)}</span>
                                </div>
                            </div>
                        </>
                    ) : (
                        <span className="block h-7 rounded-sm border border-line bg-surface-hover">
                            <span className="sr-only">
                                {t('hostMonitoring.states.not_checked')}
                            </span>
                        </span>
                    )}
                </li>
            ))}
        </ol>
    )
}
