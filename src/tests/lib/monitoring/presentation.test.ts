import { expect, test } from 'bun:test'

import { durationSeries, monitoringSince } from '../../../lib/monitoring/presentation.ts'

const now = Date.parse('2026-10-29T12:00:00.000Z')

test('The period becomes the since of the history, recent checks have none', () => {
    expect(monitoringSince('recent', now)).toBeUndefined()
    expect(monitoringSince('hour', now)).toBe('2026-10-29T11:00:00.000Z')
    expect(monitoringSince('day', now)).toBe('2026-10-28T12:00:00.000Z')
    expect(monitoringSince('week', now)).toBe('2026-10-22T12:00:00.000Z')
})

function check(minutesAgo: number, status = 'healthy', durationMs: number | null = 10) {
    return {
        id: `check-${minutesAgo}`,
        checkedAt: new Date(now - minutesAgo * 60_000),
        status,
        durationMs,
    }
}

test('The chart series is in time order and an unknown check is a gap', () => {
    const series = durationSeries([check(0, 'unknown', 30), check(2, 'healthy', 0), check(1)])
    expect(series.map((row) => row.id)).toEqual(['check-2', 'check-1', 'check-0'])
    expect(series.map((row) => row.durationMs)).toEqual([0, 10, null])
})
