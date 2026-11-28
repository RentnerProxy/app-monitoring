import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { DetailSectionProps } from '../Types/host-detail.types.ts'

const inputClassName =
    'h-10 w-full rounded-lg border bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60'

export default function SettingsTab({ state, handler }: DetailSectionProps) {
    const { t } = useMonitoringContext()
    const { form } = state
    const locked = !form.ready || form.pending
    return (
        <div className="grid min-w-0 gap-4 pt-2">
            {!state.policy ? (
                <p className="m-0 text-sm text-muted">{t('hostMonitoring.noPolicy')}</p>
            ) : null}
            {form.eligibleDomains.length === 0 ? (
                <p role="alert" className="m-0 text-sm text-danger">
                    {t('hostMonitoring.noDomains')}
                </p>
            ) : null}
            {state.policy?.availability === 'domain_removed' ? (
                <p role="alert" className="m-0 text-sm text-danger">
                    {t('hostMonitoring.domainRemoved')}
                </p>
            ) : null}
            {state.canWrite ? (
                <form
                    id={`${state.id}-form`}
                    aria-label={t('hostMonitoring.settings')}
                    noValidate
                    className="grid gap-5"
                >
                    <label className="flex items-center gap-3 text-sm font-semibold">
                        <input
                            type="checkbox"
                            name="enabled"
                            checked={form.values.enabled}
                            onChange={(event) => handler.handleEnabled(event.target.checked)}
                            disabled={locked || form.eligibleDomains.length === 0}
                            className="size-4 accent-accent"
                        />
                        {t('hostMonitoring.enabled')}
                    </label>
                    <div className="grid gap-1.5">
                        <label htmlFor={`${state.id}-domain`} className="text-sm font-semibold">
                            {t('hostMonitoring.domain')}
                        </label>
                        <select
                            id={`${state.id}-domain`}
                            name="domain"
                            value={form.values.domain}
                            onChange={(event) => handler.handleDomain(event.target.value)}
                            disabled={locked || form.eligibleDomains.length === 0}
                            aria-invalid={form.errorMessages.domain !== undefined}
                            aria-describedby={
                                form.errorMessages.domain ? `${state.id}-domain-error` : undefined
                            }
                            className={`${inputClassName} ${form.errorMessages.domain ? 'border-danger' : 'border-line-strong'}`}
                        >
                            {form.values.domain === '' ? (
                                <option value="" disabled>
                                    {t('hostMonitoring.domain')}
                                </option>
                            ) : null}
                            {form.domainOptions.map((domain) => (
                                <option key={domain} value={domain}>
                                    {domain}
                                </option>
                            ))}
                        </select>
                        {form.errorMessages.domain ? (
                            <p id={`${state.id}-domain-error`} className="m-0 text-xs text-danger">
                                {form.errorMessages.domain}
                            </p>
                        ) : null}
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                        {form.numericFields.map((field) => {
                            const error = form.errorMessages[field.name]
                            const inputId = `${state.id}-${field.name}`
                            const hint = field.name === 'expectedStatus'
                            return (
                                <div key={field.name} className="grid content-start gap-1.5">
                                    <label htmlFor={inputId} className="text-sm font-semibold">
                                        {t(`hostMonitoring.${field.name}`)}
                                    </label>
                                    <input
                                        id={inputId}
                                        name={field.name}
                                        type="number"
                                        inputMode="numeric"
                                        min={field.min}
                                        max={field.max}
                                        step={1}
                                        value={form.values[field.name]}
                                        onChange={(event) =>
                                            handler.handleNumber(field.name, event.target.value)
                                        }
                                        disabled={locked}
                                        aria-invalid={error !== undefined}
                                        aria-describedby={
                                            [
                                                hint ? `${inputId}-hint` : '',
                                                error ? `${inputId}-error` : '',
                                            ]
                                                .filter(Boolean)
                                                .join(' ') || undefined
                                        }
                                        className={`${inputClassName} font-mono ${error ? 'border-danger' : 'border-line-strong'}`}
                                    />
                                    {hint ? (
                                        <p
                                            id={`${inputId}-hint`}
                                            className="m-0 text-xs text-muted"
                                        >
                                            {t('hostMonitoring.expectedStatusHint')}
                                        </p>
                                    ) : null}
                                    {error ? (
                                        <p
                                            id={`${inputId}-error`}
                                            className="m-0 text-xs text-danger"
                                        >
                                            {error}
                                        </p>
                                    ) : null}
                                </div>
                            )
                        })}
                    </div>
                </form>
            ) : (
                <>
                    <p className="m-0 text-sm text-muted">{t('monitoring.readOnly')}</p>
                    {state.policy ? (
                        <dl className="m-0 grid grid-cols-2 gap-3 text-sm">
                            {form.numericFields.map((field) => (
                                <div key={field.name}>
                                    <dt className="text-muted">
                                        {t(`hostMonitoring.${field.name}`)}
                                    </dt>
                                    <dd className="m-0 font-mono">
                                        {state.policy?.settings[field.name]}
                                    </dd>
                                </div>
                            ))}
                            <div>
                                <dt className="text-muted">{t('hostMonitoring.domain')}</dt>
                                <dd className="m-0 break-all">{state.policy.settings.domain}</dd>
                            </div>
                        </dl>
                    ) : null}
                </>
            )}
        </div>
    )
}
