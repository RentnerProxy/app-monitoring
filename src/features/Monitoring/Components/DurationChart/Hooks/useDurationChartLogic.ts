import { crosshair, defineChart, lineY } from '@tanstack/charts'
import { scaleLinear } from '@tanstack/charts/scales/linear'
import { tooltip } from '@tanstack/charts/tooltip'
import { portal } from '@tanstack/charts/tooltip/portal'
import { useMemo } from 'react'

import { durationSeries } from '@/lib/monitoring/presentation.ts'
import type { SampleView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'

const tooltipClassName = String.raw`[--ts-chart-tooltip-background:var(--surface-raised)] [--ts-chart-tooltip-color:var(--ink)] [--ts-chart-tooltip-border:1px_solid_var(--line-strong)] [--ts-chart-tooltip-border-radius:0.75rem] [--ts-chart-tooltip-padding:0.75rem] [&_.ts-chart-tooltip\_\_rows]:grid [&_.ts-chart-tooltip\_\_rows]:gap-1.5 [&_.ts-chart-tooltip\_\_row:first-child>span:last-child]:font-mono [&_.ts-chart-tooltip\_\_row:first-child>span:last-child]:text-lg [&_.ts-chart-tooltip\_\_row:first-child>span:last-child]:font-bold`

/**
 * The response duration of the shown checks as a line: an unknown check has no duration and
 * leaves a gap, and the tooltip names the time, the duration (red when unhealthy), the status and
 * the HTTP status.
 */
export function useDurationChartLogic(samples: readonly SampleView[]) {
    const { t, locale } = useMonitoringContext()
    const definition = useMemo(() => {
        const rows = durationSeries(samples)
        const first = rows[0]?.checkedAt.getTime() ?? 0
        const last = rows.at(-1)?.checkedAt.getTime() ?? 1
        const maximum = Math.max(1, ...rows.map((row) => row.durationMs ?? 0))
        const time = new Intl.DateTimeFormat(locale, {
            ...(last - first > 86_400_000 ? ({ day: 'numeric', month: 'short' } as const) : {}),
            hour: '2-digit',
            minute: '2-digit',
        })
        const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' })
        const milliseconds = new Intl.NumberFormat(locale, {
            style: 'unit',
            unit: 'millisecond',
            unitDisplay: 'short',
            maximumFractionDigits: 0,
        })
        return defineChart({
            marks: [
                lineY(rows, {
                    id: 'monitoring-duration',
                    key: 'id',
                    x: (row) => row.checkedAt.getTime(),
                    y: 'durationMs',
                    points: true,
                    stroke: 'var(--accent)',
                    strokeWidth: 2,
                }),
                crosshair({ x: true, y: false, stroke: 'var(--muted)', strokeDasharray: '3 4' }),
            ],
            scales: {
                x: {
                    scale: () => scaleLinear().domain([first, last]),
                    axis: { ticks: { count: 4, format: (value) => time.format(Number(value)) } },
                },
                y: {
                    scale: () => scaleLinear().domain([0, maximum]),
                    nice: true,
                    grid: true,
                    axis: {
                        ticks: {
                            ...(maximum <= 1 ? { values: [0, 1] } : { count: 4 }),
                            format: (value) => milliseconds.format(Number(value)),
                        },
                    },
                },
            },
            margin: { left: 65, right: 15, top: 12, bottom: 30 },
            focus: 'nearest-x',
            tooltip: {
                use: tooltip,
                portal,
                className: tooltipClassName,
                content: (points) => {
                    const row = points[0]?.datum
                    if (!row || row.durationMs === null) return { rows: [] }
                    return {
                        title: date.format(row.checkedAt),
                        rows: [
                            {
                                label: t('hostMonitoring.duration'),
                                value: milliseconds.format(row.durationMs),
                                color:
                                    row.status === 'unhealthy' ? 'var(--danger)' : 'var(--accent)',
                            },
                            {
                                label: t('hostMonitoring.status'),
                                value: t(`hostMonitoring.states.${row.status}`),
                            },
                            {
                                label: t('hostMonitoring.httpStatus'),
                                value: String(row.httpStatus ?? '—'),
                            },
                        ],
                    }
                },
            },
            focusRing: { fill: 'var(--surface-raised)', stroke: 'var(--accent)', strokeWidth: 2 },
            theme: {
                foreground: 'var(--ink)',
                muted: 'var(--muted)',
                grid: 'var(--line)',
                background: 'transparent',
            },
        })
    }, [samples, locale, t])
    return {
        state: {
            definition,
            title: t('hostMonitoring.chart'),
            description: t('hostMonitoring.chartDescription'),
        },
    }
}
