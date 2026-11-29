import { MONITORING_BOUNDS, MONITORING_DEFAULTS, PROBE_TIMEOUT_MAX_MS } from './config.ts'
import type { MonitoringSettings } from './settings.ts'
import type { DraftErrors, DraftValues, NumericSetting } from './Types/policy-form.types.ts'
import type { HostPolicyView } from './Types/views.types.ts'

export const numericSettings: readonly NumericSetting[] = [
    'intervalSeconds',
    'timeoutMs',
    'expectedStatus',
    'failureThreshold',
    'recoveryThreshold',
    'retentionDays',
    'sampleLimit',
    'incidentLimit',
]

/** The `domain` pattern of `SavePolicy`: an exact domain, never a wildcard. */
const exactDomain =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:[.][a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u

/** The domains of a host that a policy may probe: exact domains, no wildcards. */
export function eligibleDomains(domains: readonly string[]): string[] {
    return domains.filter((domain) => domain.length <= 253 && exactDomain.test(domain))
}

/**
 * The range a save accepts. A stored or imported policy may hold a timeout up to 10,000 ms, but
 * `save-host-policy` accepts at most the probe deadline of the platform.
 */
export function savableRange(name: NumericSetting): readonly [number, number] {
    const [min, max] = MONITORING_BOUNDS[name]
    return name === 'timeoutMs' ? [min, Math.min(max, PROBE_TIMEOUT_MAX_MS)] : [min, max]
}

function readInteger(value: string) {
    return /^\d{1,9}$/u.test(value.trim()) ? Number(value.trim()) : undefined
}

/** The errors of a draft, by field. An empty object means the draft can be saved. */
export function validateDraft(values: DraftValues, domains: readonly string[]): DraftErrors {
    const errors: DraftErrors = {}
    if (!eligibleDomains(domains).includes(values.domain)) errors.domain = { kind: 'domain' }
    for (const name of numericSettings) {
        const [min, max] = savableRange(name)
        const value = readInteger(values[name])
        if (name === 'timeoutMs' && value !== undefined && value > max) {
            errors.timeoutMs = { kind: 'timeoutTooHigh', max }
        } else if (value === undefined || value < min || value > max) {
            errors[name] = { kind: 'range', min, max }
        }
    }
    return errors
}

export function draftValues(settings: MonitoringSettings): DraftValues {
    return {
        domain: settings.domain,
        enabled: settings.enabled,
        intervalSeconds: String(settings.intervalSeconds),
        timeoutMs: String(settings.timeoutMs),
        expectedStatus: String(settings.expectedStatus),
        failureThreshold: String(settings.failureThreshold),
        recoveryThreshold: String(settings.recoveryThreshold),
        retentionDays: String(settings.retentionDays),
        sampleLimit: String(settings.sampleLimit),
        incidentLimit: String(settings.incidentLimit),
    }
}

/** The settings of a valid draft, as `save-host-policy` takes them. */
export function draftSettings(values: DraftValues): MonitoringSettings {
    const number = (name: NumericSetting) => readInteger(values[name]) ?? MONITORING_DEFAULTS[name]
    return {
        domain: values.domain,
        enabled: values.enabled,
        intervalSeconds: number('intervalSeconds'),
        timeoutMs: number('timeoutMs'),
        expectedStatus: number('expectedStatus'),
        failureThreshold: number('failureThreshold'),
        recoveryThreshold: number('recoveryThreshold'),
        retentionDays: number('retentionDays'),
        sampleLimit: number('sampleLimit'),
        incidentLimit: number('incidentLimit'),
    }
}

/** What a draft starts from: the stored policy, or the defaults with the first exact domain. */
export function startingSettings(view: HostPolicyView): MonitoringSettings {
    return (
        view.policy?.settings ?? {
            ...view.defaults,
            domain: eligibleDomains(view.domains)[0] ?? '',
        }
    )
}
