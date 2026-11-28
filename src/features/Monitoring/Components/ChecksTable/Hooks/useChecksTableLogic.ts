import { useTable } from '@tanstack/react-table'
import { useEffect, useId, useMemo, useState } from 'react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import {
    checksSearch,
    checksTableColumns,
    checksTableFeatures,
    httpStatusOptions,
    isCheckColumnId,
    missingHttpStatus,
    readDateRange,
    type CheckColumnId,
    type CheckDateRange,
} from '@/lib/monitoring/checks-table.ts'
import type { SampleView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { ChecksTableLogicResult, ChecksTableProps } from '../Types/checks-table.types.ts'

const getRowId = (sample: SampleView) => sample.id

function filterText(value: unknown) {
    return typeof value === 'string' ? value : ''
}

/**
 * The loaded checks as a table: newest first, a debounced search over what a row shows, column
 * filters, and pages of 10. Polling and older pages keep the page, sort and filters.
 */
export function useChecksTableLogic(samples: ChecksTableProps['samples']): ChecksTableLogicResult {
    const { t, locale, formatDateTime } = useMonitoringContext()
    const id = useId()
    const [showFilters, setShowFilters] = useState(false)
    const [searchInput, setSearchInput] = useState('')
    const data = useMemo(() => [...samples], [samples])
    const columns = useMemo(
        () =>
            checksTableColumns({
                checkedAt: t('hostMonitoring.checkedAt'),
                status: t('hostMonitoring.status'),
                durationMs: t('hostMonitoring.duration'),
                httpStatus: t('hostMonitoring.httpStatus'),
                code: t('hostMonitoring.outcome'),
            }),
        [t],
    )
    const globalFilterFn = useMemo(
        () =>
            checksSearch(
                (sample) =>
                    [
                        formatDateTime(sample.checkedAt),
                        t(`hostMonitoring.states.${sample.status}`),
                        t(`hostMonitoring.codes.${sample.code}`),
                        sample.durationMs === null ? '' : `${sample.durationMs} ms`,
                        sample.httpStatus ?? '',
                    ].join(' '),
                locale,
            ),
        [formatDateTime, locale, t],
    )
    const table = useTable({
        features: checksTableFeatures,
        data,
        columns,
        getRowId,
        globalFilterFn,
        autoResetPageIndex: false,
        initialState: {
            sorting: [{ id: 'checkedAt', desc: true }],
            pagination: { pageIndex: 0, pageSize: MONITORING_UI.tablePageSize },
        },
    })
    const { setGlobalFilter, firstPage, setPageIndex } = table
    const { pagination, columnFilters, globalFilter } = table.state
    const pageCount = table.getPageCount()

    useEffect(() => {
        const timeout = window.setTimeout(() => {
            setGlobalFilter(searchInput)
            firstPage()
        }, MONITORING_UI.searchDebounceMs)
        return () => window.clearTimeout(timeout)
    }, [searchInput, setGlobalFilter, firstPage])

    useEffect(() => {
        // Fewer rows after a refresh: stay on the last page that still exists.
        const last = Math.max(pageCount - 1, 0)
        if (pagination.pageIndex > last) setPageIndex(last)
    }, [pageCount, pagination.pageIndex, setPageIndex])

    const filterValue = (columnId: CheckColumnId) =>
        columnFilters.find((filter) => filter.id === columnId)?.value
    const range = readDateRange(filterValue('checkedAt'))
    const filtered = table.getFilteredRowModel().rows.length
    const rows = table.getRowModel().rows.map((row) => row.original)
    const rangeStart = filtered === 0 ? 0 : pagination.pageIndex * pagination.pageSize + 1

    return {
        state: {
            ids: { title: `${id}-title`, search: `${id}-search`, filters: `${id}-filters` },
            searchInput,
            showFilters,
            activeFilterCount: columnFilters.length + (filterText(globalFilter).trim() ? 1 : 0),
            filters: {
                status: filterText(filterValue('status')),
                httpStatus: filterText(filterValue('httpStatus')),
                code: filterText(filterValue('code')),
                from: range?.from ?? '',
                to: range?.to ?? '',
            },
            options: {
                status: (['healthy', 'unhealthy', 'unknown'] as const).map((value) => ({
                    value,
                    label: t(`hostMonitoring.states.${value}`),
                })),
                httpStatus: httpStatusOptions(data).map((value) => ({
                    value: value === null ? missingHttpStatus : String(value),
                    label:
                        value === null
                            ? t('hostMonitoring.table.missingHttpStatus')
                            : String(value),
                })),
                code: [...new Set(data.map((sample) => sample.code))].map((value) => ({
                    value,
                    label: t(`hostMonitoring.codes.${value}`),
                })),
            },
            headers: table.getFlatHeaders().flatMap((header) =>
                isCheckColumnId(header.column.id)
                    ? [
                          {
                              id: header.column.id,
                              label: String(header.column.columnDef.header ?? header.column.id),
                              sorted: header.column.getIsSorted(),
                          },
                      ]
                    : [],
            ),
            rows,
            empty: data.length === 0,
            filteredEmpty: data.length > 0 && filtered === 0,
            description: t('hostMonitoring.table.description', { count: data.length }),
            pagination: {
                page: pagination.pageIndex + 1,
                pageCount: Math.max(pageCount, 1),
                pageSize: pagination.pageSize,
                pageSizes: MONITORING_UI.tablePageSizes,
                range: t('table.pagination.range', {
                    from: rangeStart,
                    to: Math.min(rangeStart + rows.length - 1, filtered),
                    count: filtered,
                    item: t('hostMonitoring.table.itemLabel'),
                }),
                canPrevious: table.getCanPreviousPage(),
                canNext: table.getCanNextPage(),
            },
        },
        handler: {
            handleSearch: setSearchInput,
            handleToggleFilters: () => setShowFilters((current) => !current),
            handleResetFilters: () => {
                setSearchInput('')
                table.setGlobalFilter('')
                table.resetColumnFilters(true)
                table.firstPage()
            },
            handleSort: (columnId) => {
                table.getColumn(columnId)?.toggleSorting()
                table.firstPage()
            },
            handleFilter: (columnId, value) => {
                table.getColumn(columnId)?.setFilterValue(value || undefined)
                table.firstPage()
            },
            handleDateRange: (part, value) => {
                const next: CheckDateRange = { ...range, [part]: value || undefined }
                table
                    .getColumn('checkedAt')
                    ?.setFilterValue(next.from || next.to ? next : undefined)
                table.firstPage()
            },
            handlePageSize: (value) => {
                const size = Number(value)
                if (!MONITORING_UI.tablePageSizes.some((option) => option === size)) return
                table.setPageSize(size)
                table.firstPage()
            },
            handlePage: (step) => {
                if (step === 'first') table.firstPage()
                else if (step === 'previous') table.previousPage()
                else if (step === 'next') table.nextPage()
                else table.lastPage()
            },
        },
    }
}
