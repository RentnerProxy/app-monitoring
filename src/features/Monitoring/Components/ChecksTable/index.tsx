import { useMonitoringContext } from '../../Hooks/useMonitoringContext.ts'
import ActionButton from '../ActionButton.tsx'
import AvailabilityBadge from '../AvailabilityBadge.tsx'
import ChecksTableFilters from './Components/ChecksTableFilters.tsx'
import ChecksTablePagination from './Components/ChecksTablePagination.tsx'
import { useChecksTableLogic } from './Hooks/useChecksTableLogic.ts'
import type { ChecksTableProps } from './Types/checks-table.types.ts'

export default function ChecksTable({ samples, more, loadingMore, onLoadMore }: ChecksTableProps) {
    const { state, handler } = useChecksTableLogic(samples)
    const { t, formatDateTime } = useMonitoringContext()
    return (
        <section aria-labelledby={state.ids.title} className="grid min-w-0 gap-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="grid gap-0.5">
                    <span className="font-mono text-[0.65rem] tracking-wider text-muted uppercase">
                        {t('hostMonitoring.table.eyebrow')}
                    </span>
                    <h2 id={state.ids.title} className="m-0 text-sm font-bold">
                        {t('hostMonitoring.observations')}
                    </h2>
                    <p className="m-0 text-xs text-muted">{state.description}</p>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <label htmlFor={state.ids.search} className="sr-only">
                        {t('hostMonitoring.table.searchLabel')}
                    </label>
                    <input
                        id={state.ids.search}
                        type="search"
                        maxLength={200}
                        value={state.searchInput}
                        placeholder={t('hostMonitoring.table.searchPlaceholder')}
                        onChange={(event) => handler.handleSearch(event.target.value)}
                        className="h-9 w-full min-w-0 rounded-lg border border-line-strong bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent sm:w-64"
                    />
                    <ActionButton
                        aria-expanded={state.showFilters}
                        aria-controls={state.ids.filters}
                        onClick={handler.handleToggleFilters}
                    >
                        {t('table.filters')}
                        {state.activeFilterCount > 0 ? (
                            <span className="rounded-full bg-accent-muted px-1.5 text-xs text-accent">
                                {state.activeFilterCount}
                            </span>
                        ) : null}
                    </ActionButton>
                    {more ? (
                        <ActionButton
                            disabled={loadingMore}
                            aria-busy={loadingMore}
                            onClick={onLoadMore}
                        >
                            {t('hostMonitoring.table.loadOlder')}
                        </ActionButton>
                    ) : null}
                </div>
            </div>
            <ChecksTableFilters state={state} handler={handler} />
            <div className="overflow-x-auto rounded-xl border border-line">
                <table className="w-full min-w-[40rem] border-collapse text-sm">
                    <thead className="bg-surface-raised font-mono text-[0.65rem] tracking-wider text-muted uppercase">
                        <tr>
                            {state.headers.map((header) => (
                                <th
                                    key={header.id}
                                    scope="col"
                                    aria-sort={
                                        header.sorted === 'asc'
                                            ? 'ascending'
                                            : header.sorted === 'desc'
                                              ? 'descending'
                                              : 'none'
                                    }
                                    className="border-b border-line px-3 text-left"
                                >
                                    <button
                                        type="button"
                                        aria-label={t('table.sortBy', { column: header.label })}
                                        onClick={() => handler.handleSort(header.id)}
                                        className="inline-flex h-10 items-center gap-1 uppercase hover:text-accent focus-visible:outline-2 focus-visible:outline-accent"
                                    >
                                        {header.label}
                                        <span aria-hidden="true" className="text-accent">
                                            {header.sorted === 'asc'
                                                ? '↑'
                                                : header.sorted === 'desc'
                                                  ? '↓'
                                                  : '↕'}
                                        </span>
                                    </button>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {state.empty || state.filteredEmpty ? (
                            <tr>
                                <td colSpan={state.headers.length} className="px-3 py-6">
                                    <p className="m-0 font-semibold">
                                        {state.empty
                                            ? t('hostMonitoring.noData')
                                            : t('hostMonitoring.table.filteredEmptyTitle')}
                                    </p>
                                    <p className="m-0 text-xs text-muted">
                                        {state.empty
                                            ? t('hostMonitoring.table.description', { count: 0 })
                                            : t('hostMonitoring.table.filteredEmptyDescription')}
                                    </p>
                                </td>
                            </tr>
                        ) : (
                            state.rows.map((sample) => (
                                <tr key={sample.id} className="border-b border-line last:border-0">
                                    <td className="px-3 py-2">
                                        <time
                                            dateTime={sample.checkedAt.toISOString()}
                                            className="whitespace-nowrap"
                                        >
                                            {formatDateTime(sample.checkedAt)}
                                        </time>
                                    </td>
                                    <td className="px-3 py-2">
                                        <AvailabilityBadge availability={sample.status} />
                                    </td>
                                    <td className="px-3 py-2 font-mono whitespace-nowrap">
                                        {sample.durationMs === null
                                            ? '—'
                                            : `${sample.durationMs} ms`}
                                    </td>
                                    <td className="px-3 py-2 font-mono">
                                        {sample.httpStatus ?? '—'}
                                    </td>
                                    <td className="px-3 py-2">
                                        {t(`hostMonitoring.codes.${sample.code}`)}
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>
            </div>
            <ChecksTablePagination state={state} handler={handler} />
        </section>
    )
}
