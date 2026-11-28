import { ToastProvider } from '@rentnerkev/toasts'

import HostDetail from './Components/HostDetail/index.tsx'
import HostList from './Components/HostList/index.tsx'
import { MonitoringContext } from './Hooks/useMonitoringContext.ts'
import { useMonitoringLogic } from './Hooks/useMonitoringLogic.ts'

export default function Monitoring() {
    const { state, handler } = useMonitoringLogic()
    const { t } = state.context
    return (
        <MonitoringContext.Provider value={state.context}>
            <main
                className={`mx-auto grid min-w-0 gap-4 ${state.slot === 'proxyHostTab' ? 'p-3' : 'max-w-5xl p-4 sm:p-6'}`}
            >
                {state.view.kind === 'missingHost' ? (
                    <p role="alert" className="text-sm text-danger">
                        {t('monitoring.missingHost')}
                    </p>
                ) : state.view.kind === 'detail' ? (
                    <HostDetail
                        key={state.view.hostId}
                        hostId={state.view.hostId}
                        embedded={state.view.embedded}
                        onBack={state.view.embedded ? undefined : handler.handleBack}
                    />
                ) : (
                    <HostList onOpenHost={handler.handleOpenHost} />
                )}
            </main>
            <ToastProvider
                locale={state.toastLocale}
                messages={state.toastMessages}
                position="top-right"
            >
                {null}
            </ToastProvider>
        </MonitoringContext.Provider>
    )
}
