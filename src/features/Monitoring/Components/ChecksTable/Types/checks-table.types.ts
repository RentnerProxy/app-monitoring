import type { CheckColumnId } from '@/lib/monitoring/checks-table.ts'
import type { SampleView } from '@/lib/monitoring/Types/views.types.ts'

export interface ChecksTableProps {
    readonly samples: readonly SampleView[]
    readonly more: boolean
    readonly loadingMore: boolean
    readonly onLoadMore: () => void
}

export interface FilterOption {
    readonly value: string
    readonly label: string
}

export interface ChecksTableHeader {
    readonly id: CheckColumnId
    readonly label: string
    readonly sorted: 'asc' | 'desc' | false
}

export type PageStep = 'first' | 'previous' | 'next' | 'last'

export interface ChecksTableState {
    readonly ids: { readonly title: string; readonly search: string; readonly filters: string }
    readonly searchInput: string
    readonly showFilters: boolean
    readonly activeFilterCount: number
    readonly filters: {
        readonly status: string
        readonly httpStatus: string
        readonly code: string
        readonly from: string
        readonly to: string
    }
    readonly options: {
        readonly status: readonly FilterOption[]
        readonly httpStatus: readonly FilterOption[]
        readonly code: readonly FilterOption[]
    }
    readonly headers: readonly ChecksTableHeader[]
    readonly rows: readonly SampleView[]
    readonly empty: boolean
    readonly filteredEmpty: boolean
    readonly description: string
    readonly pagination: {
        readonly page: number
        readonly pageCount: number
        readonly pageSize: number
        readonly pageSizes: readonly number[]
        readonly range: string
        readonly canPrevious: boolean
        readonly canNext: boolean
    }
}

export interface ChecksTableHandler {
    readonly handleSearch: (value: string) => void
    readonly handleToggleFilters: () => void
    readonly handleResetFilters: () => void
    readonly handleSort: (columnId: CheckColumnId) => void
    readonly handleFilter: (columnId: 'status' | 'httpStatus' | 'code', value: string) => void
    readonly handleDateRange: (part: 'from' | 'to', value: string) => void
    readonly handlePageSize: (value: string) => void
    readonly handlePage: (step: PageStep) => void
}

export interface ChecksTableLogicResult {
    readonly state: ChecksTableState
    readonly handler: ChecksTableHandler
}

export interface ChecksTablePartProps {
    readonly state: ChecksTableState
    readonly handler: ChecksTableHandler
}
