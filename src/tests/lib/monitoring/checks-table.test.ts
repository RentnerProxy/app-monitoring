import { expect, test } from 'bun:test'

import { constructTable, tableFeatures } from '@tanstack/react-table'
import { storeReactivityBindings } from '@tanstack/table-core/store-reactivity-bindings'

import {
    checksSearch,
    checksTableColumns,
    checksTableFeatures,
    httpStatusOptions,
    pageRange,
    readDateRange,
} from '../../../lib/monitoring/checks-table.ts'
import type { SampleView } from '../../../lib/monitoring/Types/views.types.ts'

const newest = new Date(2026, 9, 29, 12, 0, 0).getTime()
// 25 checks a minute apart, oldest first: healthy 200, unhealthy 503, unknown without a response.
const samples: SampleView[] = Array.from({ length: 25 }, (_, index): SampleView => {
    const kind = index % 3
    return {
        id: `check-${index}`,
        checkedAt: new Date(newest - index * 60_000),
        status: kind === 0 ? 'healthy' : kind === 1 ? 'unhealthy' : 'unknown',
        code:
            kind === 0
                ? 'expected_status'
                : kind === 1
                  ? 'unexpected_status'
                  : 'runtime_unavailable',
        durationMs: kind === 2 ? null : index * 10,
        httpStatus: kind === 0 ? 200 : kind === 1 ? 503 : null,
    }
}).toReversed()

function createTable(data: SampleView[] = samples) {
    return constructTable({
        features: tableFeatures({
            ...checksTableFeatures,
            coreReactivityFeature: storeReactivityBindings(),
        }),
        data,
        columns: checksTableColumns({
            checkedAt: 'Checked at',
            status: 'Status',
            durationMs: 'Duration',
            httpStatus: 'HTTP status',
            code: 'Outcome',
        }),
        getRowId: (sample) => sample.id,
        globalFilterFn: checksSearch(
            (sample) =>
                [sample.status, sample.code, sample.durationMs ?? '', sample.httpStatus ?? ''].join(
                    ' ',
                ),
            'en',
        ),
        autoResetPageIndex: false,
        initialState: {
            sorting: [{ id: 'checkedAt', desc: true }],
            pagination: { pageIndex: 0, pageSize: 10 },
        },
    })
}

const ids = (table: ReturnType<typeof createTable>) =>
    table.getRowModel().rows.map((row) => row.original.id)

test('The newest check comes first, ten to a page', () => {
    const table = createTable()
    expect(ids(table)).toEqual(Array.from({ length: 10 }, (_, index) => `check-${index}`))
    expect(table.getPageCount()).toBe(3)
    table.lastPage()
    expect(ids(table)).toHaveLength(5)
    table.setSorting([{ id: 'checkedAt', desc: false }])
    table.firstPage()
    expect(ids(table)[0]).toBe('check-24')
})

test('Status and outcome filters match exactly', () => {
    const table = createTable()
    table.setColumnFilters([{ id: 'status', value: 'healthy' }])
    expect(table.getFilteredRowModel().rows).toHaveLength(9)
    expect(table.getFilteredRowModel().rows.every((row) => row.original.status === 'healthy')).toBe(
        true,
    )
    // "unhealthy" contains "healthy", but an exact filter does not match it.
    table.setColumnFilters([{ id: 'code', value: 'runtime_unavailable' }])
    expect(table.getFilteredRowModel().rows).toHaveLength(8)
})

test('The HTTP status filter matches the status or the checks without a response', () => {
    const table = createTable()
    table.setColumnFilters([{ id: 'httpStatus', value: '503' }])
    expect(table.getFilteredRowModel().rows).toHaveLength(8)
    table.setColumnFilters([{ id: 'httpStatus', value: 'missing' }])
    expect(table.getFilteredRowModel().rows.map((row) => row.original.status)).toEqual(
        Array.from({ length: 8 }, () => 'unknown'),
    )
    expect(httpStatusOptions(samples)).toEqual([null, 200, 503])
})

test('The date range keeps the checks of the chosen local days', () => {
    const older = { ...samples[0]!, id: 'older', checkedAt: new Date(2026, 9, 27, 23, 59, 0) }
    const table = createTable([...samples, older])
    table.setColumnFilters([{ id: 'checkedAt', value: { from: '2026-10-28' } }])
    expect(table.getFilteredRowModel().rows).toHaveLength(25)
    table.setColumnFilters([{ id: 'checkedAt', value: { to: '2026-10-27' } }])
    expect(table.getFilteredRowModel().rows.map((row) => row.original.id)).toEqual(['older'])
    table.setColumnFilters([{ id: 'checkedAt', value: { from: '2026-10-27', to: '2026-10-29' } }])
    expect(table.getFilteredRowModel().rows).toHaveLength(26)
    expect(readDateRange({ from: '2026-10-27' })).toEqual({ from: '2026-10-27' })
    expect(readDateRange('2026-10-27')).toBeUndefined()
})

test('The search looks at what a row shows and combines with column filters', () => {
    const table = createTable()
    table.setGlobalFilter('503')
    expect(table.getFilteredRowModel().rows).toHaveLength(8)
    table.setGlobalFilter('RUNTIME')
    expect(table.getFilteredRowModel().rows).toHaveLength(8)
    table.setColumnFilters([{ id: 'status', value: 'healthy' }])
    expect(table.getFilteredRowModel().rows).toHaveLength(0)
    table.setGlobalFilter('')
    expect(table.getFilteredRowModel().rows).toHaveLength(9)
})

test('Sorting by duration keeps measured zeroes and puts missing durations last', () => {
    const table = createTable()
    table.setPageSize(50)
    table.setSorting([{ id: 'durationMs', desc: false }])
    const durations = table.getRowModel().rows.map((row) => row.original.durationMs)
    expect(durations[0]).toBe(0)
    expect(durations.slice(-8)).toEqual(Array.from({ length: 8 }, () => null))
    table.setSorting([{ id: 'durationMs', desc: true }])
    const descending = table.getRowModel().rows.map((row) => row.original.durationMs)
    expect(descending[0]).toBe(240)
    expect(descending.slice(-8)).toEqual(Array.from({ length: 8 }, () => null))
})

test('The pagination text names the shown rows, and 0–0 when nothing matches', () => {
    expect(pageRange(0, 10, 10, 25)).toEqual({ from: 1, to: 10 })
    expect(pageRange(2, 10, 5, 25)).toEqual({ from: 21, to: 25 })
    expect(pageRange(0, 10, 0, 0)).toEqual({ from: 0, to: 0 })
    expect(pageRange(3, 10, 0, 0)).toEqual({ from: 0, to: 0 })
})
