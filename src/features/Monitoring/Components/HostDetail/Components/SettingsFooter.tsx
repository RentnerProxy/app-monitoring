import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import ActionButton from '../../ActionButton.tsx'
import type { DetailSectionProps } from '../Types/host-detail.types.ts'

export default function SettingsFooter({ state, handler }: DetailSectionProps) {
    const { t } = useMonitoringContext()
    return (
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface py-3">
            {state.form.dirty ? (
                <>
                    <span className="mr-auto text-xs text-muted">{t('hostMonitoring.dirty')}</span>
                    <ActionButton disabled={state.form.pending} onClick={handler.handleDiscard}>
                        {t('hostMonitoring.discard')}
                    </ActionButton>
                </>
            ) : null}
            {state.tab === 'settings' ? (
                <ActionButton
                    variant="primary"
                    disabled={!state.form.canSave}
                    aria-busy={state.form.pending}
                    onClick={handler.handleSave}
                >
                    {t('hostMonitoring.save')}
                </ActionButton>
            ) : null}
        </div>
    )
}
