import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import ActionButton from '../../ActionButton.tsx'
import ChecksTable from '../../ChecksTable/index.tsx'
import DurationChart from '../../DurationChart/index.tsx'
import type { DetailSectionProps } from '../Types/host-detail.types.ts'
import CheckStrip from './CheckStrip.tsx'
import OutagesList from './OutagesList.tsx'

const selectClassName =
    'h-10 w-full rounded-lg border border-line-strong bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent'

export default function OverviewTab({ state, handler }: DetailSectionProps) {
    const { t } = useMonitoringContext()
    const { history } = state
    return (
        <div className="grid min-w-0 gap-5 pt-2">
            {!state.policy ? (
                <div className="grid justify-items-start gap-3">
                    <p className="m-0 text-sm text-muted">{t('hostMonitoring.noPolicy')}</p>
                    {state.canWrite ? (
                        <ActionButton onClick={handler.handleConfigure}>
                            {t('hostMonitoring.configure')}
                        </ActionButton>
                    ) : null}
                </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
                <label className="grid gap-1.5 text-sm font-semibold">
                    {t('hostMonitoring.status')}
                    <select
                        className={selectClassName}
                        value={history.status}
                        onChange={(event) => handler.handleStatus(event.target.value)}
                    >
                        <option value="all">{t('hostMonitoring.all')}</option>
                        <option value="healthy">{t('hostMonitoring.states.healthy')}</option>
                        <option value="unhealthy">{t('hostMonitoring.states.unhealthy')}</option>
                        <option value="unknown">{t('hostMonitoring.states.unknown')}</option>
                    </select>
                </label>
                <label className="grid gap-1.5 text-sm font-semibold">
                    {t('hostMonitoring.period')}
                    <select
                        className={selectClassName}
                        value={history.period}
                        onChange={(event) => handler.handlePeriod(event.target.value)}
                    >
                        <option value="recent">{t('hostMonitoring.recent')}</option>
                        <option value="hour">{t('hostMonitoring.hour')}</option>
                        <option value="day">{t('hostMonitoring.day')}</option>
                        <option value="week">{t('hostMonitoring.week')}</option>
                    </select>
                </label>
            </div>
            {history.error ? (
                <p role="alert" className="m-0 text-sm text-danger">
                    {t('hostMonitoring.loadError')}
                </p>
            ) : history.loading ? (
                <output className="text-sm text-muted">{t('hostMonitoring.loading')}</output>
            ) : (
                <>
                    {history.samples.length > 0 ? (
                        <DurationChart samples={history.samples} />
                    ) : null}
                    <CheckStrip slots={history.slots} />
                    <OutagesList outages={history.outages} />
                    <ChecksTable
                        key={`${history.status}:${history.period}`}
                        samples={history.samples}
                        more={history.more}
                        loadingMore={history.loadingMore}
                        onLoadMore={handler.handleLoadOlder}
                    />
                    {history.capped ? (
                        <p className="m-0 text-xs text-muted">{t('hostMonitoring.historyCap')}</p>
                    ) : null}
                </>
            )}
        </div>
    )
}
