import {
    columnFilteringFeature,
    createFilteredRowModel,
    createPaginatedRowModel,
    createSortedRowModel,
    filterFn_equalsString,
    globalFilteringFeature,
    rowPaginationFeature,
    rowSortingFeature,
    sortFn_basic,
    sortFn_datetime,
    sortFn_text,
    tableFeatures,
    type ColumnDef,
    type FilterFn,
} from '@tanstack/react-table'

import type { SampleView } from './Types/views.types.ts'

export const checksTableFeatures = tableFeatures({
    columnFilteringFeature,
    globalFilteringFeature,
    filteredRowModel: createFilteredRowModel(),
    rowSortingFeature,
    sortedRowModel: createSortedRowModel(),
    sortFns: { basic: sortFn_basic, datetime: sortFn_datetime, text: sortFn_text },
    rowPaginationFeature,
    paginatedRowModel: createPaginatedRowModel(),
})

export type ChecksTableFeatures = typeof checksTableFeatures
export type CheckColumnId = 'checkedAt' | 'status' | 'durationMs' | 'httpStatus' | 'code'
export type CheckColumns = ColumnDef<ChecksTableFeatures, SampleView>[]

/** The value of the date range filter: local calendar days as `YYYY-MM-DD`, both optional. */
export interface CheckDateRange {
    readonly from?: string
    readonly to?: string
}

/** The HTTP status filter value of a check without a response. */
export const missingHttpStatus = 'missing'

function localDay(day: string | undefined, end: boolean) {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return
    const time = new Date(`${day}T${end ? '23:59:59.999' : '00:00:00.000'}`).getTime()
    return Number.isNaN(time) ? undefined : time
}

const columnIds: readonly string[] = [
    'checkedAt',
    'status',
    'durationMs',
    'httpStatus',
    'code',
] satisfies CheckColumnId[]

export function isCheckColumnId(value: string): value is CheckColumnId {
    return columnIds.includes(value)
}

function isDateRange(value: unknown): value is CheckDateRange {
    return (
        value !== null &&
        typeof value === 'object' &&
        (!('from' in value) || value.from === undefined || typeof value.from === 'string') &&
        (!('to' in value) || value.to === undefined || typeof value.to === 'string')
    )
}

/** The date range filter value of a column, when it holds one. */
export function readDateRange(value: unknown): CheckDateRange | undefined {
    return isDateRange(value) ? value : undefined
}

/** Keep the checks of the chosen local days, from the start of `from` to the end of `to`. */
const filterDateRange: FilterFn<ChecksTableFeatures, SampleView> = (row, _columnId, value) => {
    if (!isDateRange(value)) return true
    const time = row.original.checkedAt.getTime()
    const from = localDay(value.from, false)
    const to = localDay(value.to, true)
    return (from === undefined || time >= from) && (to === undefined || time <= to)
}
filterDateRange.autoRemove = (value) =>
    !isDateRange(value) || (localDay(value.from, false) ?? localDay(value.to, true)) === undefined

/** Match the HTTP status exactly; `missing` matches the checks without a response. */
const filterHttpStatus: FilterFn<ChecksTableFeatures, SampleView> = (row, _columnId, value) =>
    String(row.original.httpStatus ?? missingHttpStatus) === String(value)

/**
 * The columns of the checks table: newest first, a date range on the check time, exact filters on
 * status, HTTP status and outcome, and missing durations and statuses sorted last.
 */
export function checksTableColumns(labels: Readonly<Record<CheckColumnId, string>>): CheckColumns {
    return [
        {
            accessorKey: 'checkedAt',
            header: labels.checkedAt,
            sortFn: 'datetime',
            filterFn: filterDateRange,
            // The search looks at the whole row, so one column carries it.
            enableGlobalFilter: true,
        },
        {
            accessorKey: 'status',
            header: labels.status,
            filterFn: filterFn_equalsString,
            enableGlobalFilter: false,
        },
        {
            id: 'durationMs',
            accessorFn: (sample) => sample.durationMs ?? undefined,
            header: labels.durationMs,
            sortFn: 'basic',
            sortUndefined: 'last',
            enableColumnFilter: false,
            enableGlobalFilter: false,
        },
        {
            id: 'httpStatus',
            accessorFn: (sample) => sample.httpStatus ?? undefined,
            header: labels.httpStatus,
            sortFn: 'basic',
            sortUndefined: 'last',
            filterFn: filterHttpStatus,
            enableGlobalFilter: false,
        },
        {
            accessorKey: 'code',
            header: labels.code,
            sortFn: 'text',
            filterFn: filterFn_equalsString,
            enableGlobalFilter: false,
        },
    ]
}

/**
 * The global search over what a row shows: the formatted time, the translated status and outcome,
 * the duration and the HTTP status, case-insensitively.
 */
export function checksSearch(
    describe: (sample: SampleView) => string,
    locale: string,
): FilterFn<ChecksTableFeatures, SampleView> {
    return (row, _columnId, value) => {
        const search = String(value).trim().toLocaleLowerCase(locale)
        return !search || describe(row.original).toLocaleLowerCase(locale).includes(search)
    }
}

/**
 * The rows a page shows as the 1-based `from` and `to` of the pagination text; an empty result
 * is `0–0`.
 */
export function pageRange(pageIndex: number, pageSize: number, pageRows: number, total: number) {
    if (total === 0 || pageRows === 0) return { from: 0, to: 0 }
    const from = pageIndex * pageSize + 1
    return { from, to: Math.min(from + pageRows - 1, total) }
}

/** The HTTP status filter options in ascending order, the checks without a response first. */
export function httpStatusOptions(samples: readonly SampleView[]) {
    return [...new Set(samples.map((sample) => sample.httpStatus))].toSorted(
        (left, right) => (left ?? 0) - (right ?? 0),
    )
}
