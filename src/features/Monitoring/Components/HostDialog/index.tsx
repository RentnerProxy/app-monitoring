import { Alert, Dialog, FormActions, State, TabPanel, Tabs } from '@rentnerproxy/app-ui/react'

import { useMonitoringContext } from '../../Hooks/useMonitoringContext.ts'
import OverviewTab from './Components/OverviewTab.tsx'
import SettingsTab, { settingsFormId } from './Components/SettingsTab.tsx'
import { useHostDialogLogic } from './Hooks/useHostDialogLogic.ts'
import type { HostDialogProps } from './Types/host-dialog.types.ts'

/**
 * The Monitoring row action of the proxy host table. The app's root is this dialog, so the
 * platform draws it as its own dialog: title, tabs, body and footer, like built-in monitoring.
 */
export default function HostDialog({ hostId }: HostDialogProps) {
    const { state, handler } = useHostDialogLogic({ hostId })
    const { t } = useMonitoringContext()
    const description = state.domains.join(', ')
    return (
        <Dialog
            heading={t('hostMonitoring.title')}
            {...(description && { description })}
            size="xl"
            height="tall"
            onClose={() => {}}
        >
            {state.denied ? (
                <Alert tone="negative">{t('hostMonitoring.permissionDenied')}</Alert>
            ) : state.waiting ? (
                <State kind="loading" heading={t('monitoring.waiting')} />
            ) : state.loading ? (
                <State kind="loading" heading={t('hostMonitoring.loading')} />
            ) : state.notFound ? (
                <Alert tone="negative">{t('monitoring.hostNotFound')}</Alert>
            ) : state.loadError || !state.view ? (
                <Alert tone="negative">{t('hostMonitoring.loadError')}</Alert>
            ) : (
                <>
                    <Tabs
                        slot="navigation"
                        label={t('hostMonitoring.title')}
                        value={state.tab}
                        onChange={({ value }) => handler.handleTab(value)}
                    >
                        <TabPanel value="overview" label={t('hostMonitoring.overview')}>
                            <OverviewTab state={state} handler={handler} />
                        </TabPanel>
                        <TabPanel
                            value="settings"
                            label={t('hostMonitoring.settings')}
                            invalid={state.canWrite && Object.keys(state.form.errors).length > 0}
                        >
                            <SettingsTab state={state} handler={handler} />
                        </TabPanel>
                    </Tabs>
                    {state.canWrite ? (
                        <FormActions
                            slot="footer"
                            form={settingsFormId}
                            saveLabel={t('hostMonitoring.save')}
                            discardLabel={t('hostMonitoring.discard')}
                            dirtyLabel={t('hostMonitoring.dirty')}
                            closeLabel={t('hostMonitoring.close')}
                        />
                    ) : null}
                </>
            )}
        </Dialog>
    )
}
