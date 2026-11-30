import type { Translate } from '@/lib/Language/Types/language.types.ts'

import { durationSeries } from './presentation.ts'
import type { Availability, MonitoringState } from './types.ts'
import type { OutageView, SampleView } from './Types/views.types.ts'

/*
 * What the Monitoring dialog hands the platform's UI kit: chart points, strip items, table columns
 * and rows. Every text is translated here, since the platform draws plain text only.
 */

export type MonitoringTone = 'positive' | 'negative' | 'warning' | 'neutral' | 'paused' | 'stale'

/** The badge tone of each availability; the same mapping as the host table column. */
export const availabilityTones: Readonly<Record<Availability, MonitoringTone>> = {
    healthy: 'positive',
    unhealthy: 'negative',
    unknown: 'neutral',
    not_checked: 'neutral',
    stale: 'stale',
    disabled: 'paused',
    host_disabled: 'paused',
    domain_removed: 'warning',
}

const recordId = /^[a-z0-9][a-z0-9_-]{0,63}$/u

/** A UI kit record ID: the sample or outage ID when it is one, else its position. */
function rowId(id: string, index: number) {
    const lower = id.toLowerCase()
    return recordId.test(lower) ? lower : `row-${index}`
}

function stateLabel(t: Translate, state: MonitoringState) {
    return t(`hostMonitoring.states.${state}`)
}

const durationText = (sample: SampleView) =>
    sample.durationMs === null ? '—' : `${sample.durationMs} ms`

const httpText = (sample: SampleView) =>
    sample.httpStatus === null ? '—' : String(sample.httpStatus)

/** The response duration chart: the shown checks in time order; an unknown check is a gap. */
export function chartPoints(samples: readonly SampleView[], t: Translate) {
    return durationSeries(samples).map((sample, index) => ({
        id: rowId(sample.id, index),
        time: sample.checkedAt.toISOString(),
        value: sample.durationMs,
        tone: availabilityTones[sample.status],
        details: [
            { label: t('hostMonitoring.status'), value: stateLabel(t, sample.status) },
            { label: t('hostMonitoring.httpStatus'), value: httpText(sample) },
        ],
    }))
}

/** The check strip: the newest checks, oldest first; the platform pads the empty slots. */
export function stripItems(samples: readonly SampleView[], t: Translate, slots: number) {
    return samples
        .toSorted((left, right) => left.checkedAt.getTime() - right.checkedAt.getTime())
        .slice(-slots)
        .map((sample, index) => ({
            id: rowId(sample.id, index),
            tone: availabilityTones[sample.status],
            time: sample.checkedAt.toISOString(),
            label: stateLabel(t, sample.status),
            details: [
                { label: t('hostMonitoring.duration'), value: durationText(sample) },
                { label: t('hostMonitoring.httpStatus'), value: httpText(sample) },
                {
                    label: t('hostMonitoring.outcome'),
                    value: t(`hostMonitoring.codes.${sample.code}`),
                },
            ],
        }))
}

const states: readonly MonitoringState[] = ['healthy', 'unhealthy', 'unknown']

/** The check history table: time, status, duration, HTTP status and outcome, filterable. */
export function checkColumns(samples: readonly SampleView[], t: Translate) {
    const missing = t('hostMonitoring.table.missingHttpStatus')
    const statuses = [...new Set(samples.flatMap(({ httpStatus }) => httpStatus ?? []))].toSorted(
        (left, right) => left - right,
    )
    const outcomes = [...new Set(samples.map(({ code }) => t(`hostMonitoring.codes.${code}`)))]
    return [
        {
            id: 'checked-at',
            header: t('hostMonitoring.checkedAt'),
            kind: 'time' as const,
            sortable: true,
            filter: { type: 'date-range' as const },
        },
        {
            id: 'status',
            header: t('hostMonitoring.status'),
            kind: 'badge' as const,
            sortable: true,
            filter: {
                type: 'select' as const,
                placeholder: t('hostMonitoring.all'),
                options: states.map((state) => ({
                    value: stateLabel(t, state),
                    label: stateLabel(t, state),
                })),
            },
        },
        {
            id: 'duration',
            header: t('hostMonitoring.duration'),
            kind: 'measure' as const,
            sortable: true,
        },
        {
            id: 'http-status',
            header: t('hostMonitoring.httpStatus'),
            kind: 'http-status' as const,
            sortable: true,
            filter: {
                type: 'select' as const,
                placeholder: t('hostMonitoring.table.allHttpStatuses'),
                options: [
                    ...statuses.map((status) => ({ value: String(status), label: String(status) })),
                    ...(samples.some(({ httpStatus }) => httpStatus === null)
                        ? [{ value: '—', label: missing }]
                        : []),
                ].slice(0, 100),
            },
        },
        {
            id: 'outcome',
            header: t('hostMonitoring.outcome'),
            kind: 'text' as const,
            sortable: true,
            filter: {
                type: 'select' as const,
                placeholder: t('hostMonitoring.table.allOutcomes'),
                options: outcomes.map((label) => ({ value: label, label })),
            },
        },
    ]
}

export function checkRows(samples: readonly SampleView[], t: Translate) {
    return samples.map((sample, index) => ({
        id: rowId(sample.id, index),
        cells: {
            'checked-at': { time: sample.checkedAt.toISOString() },
            status: {
                badge: {
                    tone: availabilityTones[sample.status],
                    label: stateLabel(t, sample.status),
                },
            },
            duration:
                sample.durationMs === null
                    ? null
                    : { measure: { value: sample.durationMs, unit: 'ms' as const } },
            // A check without a response shows a dash that the HTTP status filter can name.
            'http-status': sample.httpStatus === null ? '—' : { httpStatus: sample.httpStatus },
            outcome: t(`hostMonitoring.codes.${sample.code}`),
        },
    }))
}

/** The incidents of the shown period: open ones flagged, closed ones with their reason. */
export function outageColumns(t: Translate) {
    return [
        { id: 'state', header: t('hostMonitoring.status'), kind: 'badge' as const },
        { id: 'started-at', header: t('hostMonitoring.startedAt'), kind: 'time' as const },
        { id: 'detected-at', header: t('hostMonitoring.detectedAt'), kind: 'time' as const },
        {
            id: 'recovery-started-at',
            header: t('hostMonitoring.recoveryStartedAt'),
            kind: 'time' as const,
        },
        { id: 'recovered-at', header: t('hostMonitoring.recoveredAt'), kind: 'time' as const },
        // An outage ended by a change of the policy has a closing time but no recovery.
        { id: 'closed-at', header: t('hostMonitoring.closedAt'), kind: 'time' as const },
        { id: 'cause', header: t('monitoring.failureCode'), kind: 'text' as const },
    ]
}

export function outageRows(outages: readonly OutageView[], t: Translate) {
    const time = (value: Date | null) => (value ? { time: value.toISOString() } : null)
    return outages.map((outage, index) => ({
        id: rowId(outage.id, index),
        cells: {
            state: {
                badge:
                    outage.closedReason === null
                        ? { tone: 'negative' as const, label: t('hostMonitoring.openIncident') }
                        : {
                              // A recovered outage ended well; one closed by a change ended unseen.
                              tone:
                                  outage.closedReason === 'recovered'
                                      ? ('positive' as const)
                                      : ('paused' as const),
                              label: t(`hostMonitoring.closures.${outage.closedReason}`),
                          },
            },
            'started-at': time(outage.startedAt),
            'detected-at': time(outage.detectedAt),
            'recovery-started-at': time(outage.recoveryStartedAt),
            'recovered-at': time(outage.recoveredAt),
            'closed-at': time(outage.closedAt),
            cause: t(`hostMonitoring.codes.${outage.failureCode}`),
        },
    }))
}
