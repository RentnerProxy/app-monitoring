import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'

import type { CheckSlot, HistoryPeriod } from './Types/views.types.ts'

interface TimedSample {
    readonly id: string
    readonly checkedAt: Date
}

interface DurationSample extends TimedSample {
    readonly status: string
    readonly durationMs: number | null
}

const periodMs: Readonly<Record<HistoryPeriod, number>> = {
    recent: 0,
    hour: 3_600_000,
    day: 86_400_000,
    week: 604_800_000,
}

/** The start of a history period as the app's `since`, or undefined for the most recent checks. */
export function monitoringSince(period: HistoryPeriod, now: number): string | undefined {
    const milliseconds = periodMs[period]
    return milliseconds ? new Date(now - milliseconds).toISOString() : undefined
}

/**
 * The slots of the check strip: the newest checks in time order, padded on the left with empty
 * slots up to the strip length, so the newest check is always on the right.
 */
export function monitoringCheckSlots<T extends TimedSample>(
    samples: readonly T[],
    length: number = MONITORING_UI.historySlots,
): CheckSlot<T>[] {
    const recent = samples
        .toSorted((left, right) => left.checkedAt.getTime() - right.checkedAt.getTime())
        .slice(-length)
    return [
        ...Array.from({ length: length - recent.length }, (_, index) => ({
            id: `pending-${index}`,
            sample: null,
        })),
        ...recent.map((sample) => ({ id: sample.id, sample })),
    ]
}

/** The samples of the duration chart in time order. An unknown check has no duration: a gap. */
export function durationSeries<T extends DurationSample>(samples: readonly T[]): T[] {
    return samples
        .toSorted((left, right) => left.checkedAt.getTime() - right.checkedAt.getTime())
        .map((sample) => (sample.status === 'unknown' ? { ...sample, durationMs: null } : sample))
}
