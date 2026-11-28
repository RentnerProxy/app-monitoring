import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import ActionButton from '../../ActionButton.tsx'
import type { ChecksTablePartProps } from '../Types/checks-table.types.ts'

export default function ChecksTablePagination({ state, handler }: ChecksTablePartProps) {
    const { t } = useMonitoringContext()
    const { pagination } = state
    return (
        <nav
            aria-label={t('table.pagination.label')}
            className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted"
        >
            <span>{pagination.range}</span>
            <label className="flex items-center gap-2">
                {t('table.pagination.rowsPerPage')}
                <select
                    value={pagination.pageSize}
                    onChange={(event) => handler.handlePageSize(event.target.value)}
                    className="h-8 rounded-lg border border-line-strong bg-surface px-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent"
                >
                    {pagination.pageSizes.map((size) => (
                        <option key={size} value={size}>
                            {size}
                        </option>
                    ))}
                </select>
            </label>
            <div className="flex items-center gap-1">
                <ActionButton
                    variant="quiet"
                    aria-label={t('table.pagination.first')}
                    disabled={!pagination.canPrevious}
                    onClick={() => handler.handlePage('first')}
                >
                    «
                </ActionButton>
                <ActionButton
                    variant="quiet"
                    aria-label={t('table.pagination.previous')}
                    disabled={!pagination.canPrevious}
                    onClick={() => handler.handlePage('previous')}
                >
                    ‹
                </ActionButton>
                <span aria-live="polite" className="px-1 whitespace-nowrap">
                    {t('table.pagination.page', {
                        page: pagination.page,
                        count: pagination.pageCount,
                    })}
                </span>
                <ActionButton
                    variant="quiet"
                    aria-label={t('table.pagination.next')}
                    disabled={!pagination.canNext}
                    onClick={() => handler.handlePage('next')}
                >
                    ›
                </ActionButton>
                <ActionButton
                    variant="quiet"
                    aria-label={t('table.pagination.last')}
                    disabled={!pagination.canNext}
                    onClick={() => handler.handlePage('last')}
                >
                    »
                </ActionButton>
            </div>
        </nav>
    )
}
