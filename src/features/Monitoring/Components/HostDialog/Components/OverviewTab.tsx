import {
    Alert,
    Button,
    DataTable,
    Grid,
    Select,
    Stack,
    State,
    StatusStrip,
    Text,
    TimeSeriesChart,
} from '@rentnerproxy/app-ui/react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import {
    availabilityTones,
    chartPoints,
    checkColumns,
    checkRows,
    outageColumns,
    outageRows,
    stripItems,
} from '@/lib/monitoring/remote-views.ts'
import type { MonitoringState } from '@/lib/monitoring/types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { HostDialogSectionProps } from '../Types/host-dialog.types.ts'
import CurrentState from './CurrentState.tsx'

const states: readonly MonitoringState[] = ['healthy', 'unhealthy', 'unknown']
const periods = ['recent', 'hour', 'day', 'week'] as const

export default function OverviewTab({ state, handler }: HostDialogSectionProps) {
    const { t } = useMonitoringContext()
    const { history } = state
    return (
        <Stack gap="lg">
            {!state.policy ? (
                <Stack gap="sm" align="start">
                    <Text tone="muted" size="sm">
                        {t('hostMonitoring.noPolicy')}
                    </Text>
                    {state.canWrite ? (
                        <Button
                            variant="secondary"
                            label={t('hostMonitoring.configure')}
                            onPress={handler.handleConfigure}
                        />
                    ) : null}
                </Stack>
            ) : null}
            <CurrentState policy={state.policy} />
            <Grid columns={2}>
                <Select
                    name="historyStatus"
                    label={t('hostMonitoring.status')}
                    value={history.status}
                    options={[
                        { value: 'all', label: t('hostMonitoring.all') },
                        ...states.map((value) => ({
                            value,
                            label: t(`hostMonitoring.states.${value}`),
                            badge: { tone: availabilityTones[value] },
                        })),
                    ]}
                    onChange={({ value }) => handler.handleStatus(value)}
                />
                <Select
                    name="historyPeriod"
                    label={t('hostMonitoring.period')}
                    value={history.period}
                    options={periods.map((value) => ({
                        value,
                        label: t(`hostMonitoring.${value}`),
                    }))}
                    onChange={({ value }) => handler.handlePeriod(value)}
                />
            </Grid>
            {history.error ? (
                <Alert tone="negative">{t('hostMonitoring.loadError')}</Alert>
            ) : history.loading ? (
                <State kind="loading" heading={t('hostMonitoring.loading')} />
            ) : (
                <>
                    {history.samples.length > 0 ? (
                        <TimeSeriesChart
                            label={t('hostMonitoring.chart')}
                            description={t('hostMonitoring.chartDescription')}
                            unit="ms"
                            points={chartPoints(history.samples, t)}
                        />
                    ) : null}
                    <StatusStrip
                        label={t('hostMonitoring.observations')}
                        slots={MONITORING_UI.historySlots}
                        emptyLabel={t('hostMonitoring.states.not_checked')}
                        items={stripItems(history.samples, t, MONITORING_UI.historySlots)}
                    />
                    <DataTable
                        heading={t('hostMonitoring.incidents')}
                        columns={outageColumns(t)}
                        rows={outageRows(history.outages, t)}
                        pageSize={5}
                        emptyHeading={t('hostMonitoring.noIncidents')}
                    />
                    <DataTable
                        heading={t('hostMonitoring.observations')}
                        description={t('hostMonitoring.table.description', {
                            count: history.samples.length,
                        })}
                        columns={checkColumns(history.samples, t)}
                        rows={checkRows(history.samples, t)}
                        initialSort={{ column: 'checked-at', desc: true }}
                        pageSize={MONITORING_UI.tablePageSize}
                        searchable
                        searchLabel={t('hostMonitoring.table.searchLabel')}
                        searchPlaceholder={t('hostMonitoring.table.searchPlaceholder')}
                        emptyHeading={t('hostMonitoring.noData')}
                        itemLabel={t('hostMonitoring.table.itemLabel')}
                    />
                    {history.more ? (
                        <Button
                            variant="secondary"
                            label={t('hostMonitoring.table.loadOlder')}
                            pending={history.loadingMore}
                            onPress={handler.handleLoadOlder}
                        />
                    ) : null}
                    {history.capped ? (
                        <Text tone="muted" size="sm">
                            {t('hostMonitoring.historyCap')}
                        </Text>
                    ) : null}
                </>
            )}
        </Stack>
    )
}
