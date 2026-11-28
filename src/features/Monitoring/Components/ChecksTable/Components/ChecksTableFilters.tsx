import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import ActionButton from '../../ActionButton.tsx'
import type { ChecksTablePartProps } from '../Types/checks-table.types.ts'

const fieldClassName =
    'h-9 w-full rounded-lg border border-line-strong bg-surface px-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent'

export default function ChecksTableFilters({ state, handler }: ChecksTablePartProps) {
    const { t } = useMonitoringContext()
    return (
        <div
            id={state.ids.filters}
            hidden={!state.showFilters}
            className="grid gap-3 rounded-xl border border-line bg-surface-raised p-3 sm:grid-cols-2 lg:grid-cols-4"
        >
            <fieldset className="m-0 grid min-w-0 gap-1.5 border-0 p-0 sm:col-span-2 lg:col-span-1">
                <legend className="mb-1.5 p-0 text-xs font-bold text-muted">
                    {t('table.filterByDateRange')}
                </legend>
                <div className="grid grid-cols-2 gap-2">
                    <label className="grid gap-1 text-xs text-muted">
                        {t('monitoring.dateFrom')}
                        <input
                            type="date"
                            value={state.filters.from}
                            max={state.filters.to || undefined}
                            onChange={(event) =>
                                handler.handleDateRange('from', event.target.value)
                            }
                            className={fieldClassName}
                        />
                    </label>
                    <label className="grid gap-1 text-xs text-muted">
                        {t('monitoring.dateTo')}
                        <input
                            type="date"
                            value={state.filters.to}
                            min={state.filters.from || undefined}
                            onChange={(event) => handler.handleDateRange('to', event.target.value)}
                            className={fieldClassName}
                        />
                    </label>
                </div>
            </fieldset>
            <label className="grid content-start gap-1.5 text-xs font-bold text-muted">
                {t('hostMonitoring.status')}
                <select
                    value={state.filters.status}
                    onChange={(event) => handler.handleFilter('status', event.target.value)}
                    className={fieldClassName}
                >
                    <option value="">{t('hostMonitoring.all')}</option>
                    {state.options.status.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </select>
            </label>
            <label className="grid content-start gap-1.5 text-xs font-bold text-muted">
                {t('hostMonitoring.httpStatus')}
                <select
                    value={state.filters.httpStatus}
                    onChange={(event) => handler.handleFilter('httpStatus', event.target.value)}
                    className={fieldClassName}
                >
                    <option value="">{t('hostMonitoring.table.allHttpStatuses')}</option>
                    {state.options.httpStatus.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </select>
            </label>
            <label className="grid content-start gap-1.5 text-xs font-bold text-muted">
                {t('hostMonitoring.outcome')}
                <select
                    value={state.filters.code}
                    onChange={(event) => handler.handleFilter('code', event.target.value)}
                    className={fieldClassName}
                >
                    <option value="">{t('hostMonitoring.table.allOutcomes')}</option>
                    {state.options.code.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </select>
            </label>
            <div className="flex items-end sm:col-span-2 lg:col-span-4">
                <ActionButton
                    variant="quiet"
                    disabled={state.activeFilterCount === 0}
                    onClick={handler.handleResetFilters}
                >
                    {t('table.resetFilters')}
                </ActionButton>
            </div>
        </div>
    )
}
