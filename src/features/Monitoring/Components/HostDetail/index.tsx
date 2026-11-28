import { useMonitoringContext } from '../../Hooks/useMonitoringContext.ts'
import ActionButton from '../ActionButton.tsx'
import CurrentState from './Components/CurrentState.tsx'
import OverviewTab from './Components/OverviewTab.tsx'
import SettingsFooter from './Components/SettingsFooter.tsx'
import SettingsTab from './Components/SettingsTab.tsx'
import { useHostDetailLogic } from './Hooks/useHostDetailLogic.ts'
import type { HostDetailProps, HostDetailTab } from './Types/host-detail.types.ts'

const tabs: readonly HostDetailTab[] = ['overview', 'settings']

export default function HostDetail({ hostId, embedded, onBack }: HostDetailProps) {
    const { state, handler, refs } = useHostDetailLogic({ hostId })
    const { t } = useMonitoringContext()
    return (
        <section aria-labelledby={`${state.id}-title`} className="grid min-w-0 gap-4">
            {onBack ? (
                <ActionButton variant="quiet" className="justify-self-start" onClick={onBack}>
                    <span aria-hidden="true">←</span>
                    {t('monitoring.backToHosts')}
                </ActionButton>
            ) : null}
            <header className="grid gap-1">
                <h1
                    id={`${state.id}-title`}
                    className={`m-0 font-bold break-all ${embedded ? 'text-base' : 'text-xl'}`}
                >
                    {state.title}
                </h1>
                {state.domains.length > 0 ? (
                    <p className="m-0 text-sm break-all text-muted">{state.domains.join(', ')}</p>
                ) : null}
            </header>
            {state.denied ? (
                <p role="alert" className="m-0 text-sm text-danger">
                    {t('hostMonitoring.permissionDenied')}
                </p>
            ) : state.waiting ? (
                <output className="text-sm text-muted">{t('monitoring.waiting')}</output>
            ) : state.loading ? (
                <output className="text-sm text-muted">{t('hostMonitoring.loading')}</output>
            ) : state.notFound ? (
                <p role="alert" className="m-0 text-sm text-danger">
                    {t('monitoring.hostNotFound')}
                </p>
            ) : state.loadError || !state.view ? (
                <p role="alert" className="m-0 text-sm text-danger">
                    {t('hostMonitoring.loadError')}
                </p>
            ) : (
                <>
                    <CurrentState policy={state.policy} />
                    <div
                        role="tablist"
                        aria-label={t('hostMonitoring.title')}
                        className="flex gap-1 border-b border-line pb-2"
                    >
                        {tabs.map((tab) => (
                            <button
                                key={tab}
                                ref={refs.tabs[tab]}
                                id={`${state.id}-tab-${tab}`}
                                type="button"
                                role="tab"
                                aria-selected={state.tab === tab}
                                aria-controls={`${state.id}-panel-${tab}`}
                                tabIndex={state.tab === tab ? 0 : -1}
                                onClick={() => handler.handleTab(tab)}
                                onKeyDown={handler.handleTabKey}
                                className={`min-h-9 flex-1 rounded-lg px-3 py-1.5 text-sm font-bold focus-visible:outline-2 focus-visible:outline-accent sm:flex-none ${state.tab === tab ? 'bg-accent-muted text-accent' : 'text-muted hover:bg-surface-hover'}`}
                            >
                                {t(`hostMonitoring.${tab}`)}
                            </button>
                        ))}
                    </div>
                    <section
                        role="tabpanel"
                        id={`${state.id}-panel-overview`}
                        aria-labelledby={`${state.id}-tab-overview`}
                        hidden={state.tab !== 'overview'}
                        tabIndex={0}
                        className="min-w-0 focus-visible:outline-2 focus-visible:outline-accent"
                    >
                        <OverviewTab state={state} handler={handler} />
                    </section>
                    <section
                        role="tabpanel"
                        id={`${state.id}-panel-settings`}
                        aria-labelledby={`${state.id}-tab-settings`}
                        hidden={state.tab !== 'settings'}
                        tabIndex={0}
                        className="min-w-0 focus-visible:outline-2 focus-visible:outline-accent"
                    >
                        <SettingsTab state={state} handler={handler} />
                    </section>
                    {state.canWrite && (state.tab === 'settings' || state.form.dirty) ? (
                        <SettingsFooter state={state} handler={handler} />
                    ) : null}
                </>
            )}
        </section>
    )
}
