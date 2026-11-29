import { expect, test } from 'bun:test'

import { createTranslator } from '../../../lib/Language/translate.ts'
import { checkColumns, checkRows, stripItems } from '../../../lib/monitoring/remote-views.ts'
import type { SampleView } from '../../../lib/monitoring/Types/views.types.ts'

const t = createTranslator('en', 'en-GB')
const start = Date.parse('2026-06-01T11:00:00.000Z')

function sample(index: number, overrides: Partial<SampleView> = {}): SampleView {
    return {
        id: `check-${index}`,
        checkedAt: new Date(start + index * 60_000),
        status: 'healthy',
        code: 'expected_status',
        durationMs: 20 + index,
        httpStatus: 200,
        ...overrides,
    }
}

test('A check without a response gets a dash the HTTP status filter can name', () => {
    const samples = [
        sample(1),
        sample(2, {
            status: 'unhealthy',
            code: 'upstream_timeout',
            durationMs: null,
            httpStatus: null,
        }),
        sample(3, { httpStatus: 503, status: 'unhealthy', code: 'unexpected_status' }),
    ]
    const http = checkColumns(samples, t).find(({ id }) => id === 'http-status')
    expect(http?.filter?.options).toEqual([
        { value: '200', label: '200' },
        { value: '503', label: '503' },
        { value: '—', label: 'No HTTP response' },
    ])
    expect(checkRows(samples, t).map(({ cells }) => cells['http-status'])).toEqual([
        { httpStatus: 200 },
        '—',
        { httpStatus: 503 },
    ])
    // Status options name the badge labels, which the platform's select filter compares.
    const status = checkColumns(samples, t).find(({ id }) => id === 'status')
    expect(status?.filter?.options?.map(({ value }) => value)).toEqual([
        'Healthy',
        'Unhealthy',
        'Unknown',
    ])
})

test('The strip holds the newest checks, oldest first, at most its slots', () => {
    const samples = Array.from({ length: 55 }, (_, index) => sample(index)).toReversed()
    const items = stripItems(samples, t, 40)
    expect(items).toHaveLength(40)
    expect(items[0]?.id).toBe('check-15')
    expect(items.at(-1)?.id).toBe('check-54')
    expect(items.at(-1)?.details.map(({ value }) => value)).toEqual([
        '74 ms',
        '200',
        'Expected HTTP status',
    ])
})

test('An ID that is no UI kit record ID becomes the row position', () => {
    const rows = checkRows([sample(1, { id: 'Not An ID!' }), sample(2)], t)
    expect(rows.map(({ id }) => id)).toEqual(['row-0', 'check-2'])
})
