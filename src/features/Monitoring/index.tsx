import { Alert, Dialog } from '@rentnerproxy/app-ui/react'

import HostDialog from './Components/HostDialog/index.tsx'
import { MonitoringContext } from './Hooks/useMonitoringContext.ts'
import { useMonitoringLogic } from './Hooks/useMonitoringLogic.ts'

/** The app's UI: the Monitoring dialog of the proxy host the platform opened it for. */
export default function Monitoring() {
    const { state } = useMonitoringLogic()
    const { t } = state.context
    return (
        <MonitoringContext.Provider value={state.context}>
            {state.hostId ? (
                <HostDialog key={state.hostId} hostId={state.hostId} />
            ) : (
                <Dialog heading={t('hostMonitoring.title')} size="xl" height="tall">
                    <Alert tone="negative">{t('monitoring.missingHost')}</Alert>
                </Dialog>
            )}
        </MonitoringContext.Provider>
    )
}
