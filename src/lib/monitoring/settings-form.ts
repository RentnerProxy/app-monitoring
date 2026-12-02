import { draftValues, numericSettings, startingSettings } from './policy-form.ts'
import type { MonitoringSettings } from './settings.ts'
import type { DraftValues } from './Types/policy-form.types.ts'
import type { HostPolicyView } from './Types/views.types.ts'

// Both UI kit versions use the same bridge context; a host can still enforce the old select limit.
export const legacyDomainOptionLength = 200
const domainOptionLimit = 250

/** A value of the platform-held settings form: what the UI kit form fields hold. */
export type SettingsFormValue = string | number | boolean | null
export type SettingsFormValues = Readonly<Record<string, SettingsFormValue>>

/** What the settings form starts from, with the version a save expects. */
export interface SettingsFormSnapshot {
    readonly values: SettingsFormValues
    /** The policy version, or `new` while the host has no policy. */
    readonly version: string
    readonly expectedVersion: string | null
}

export function settingsFormValues(settings: MonitoringSettings): SettingsFormValues {
    return {
        enabled: settings.enabled,
        domain: settings.domain,
        intervalSeconds: settings.intervalSeconds,
        timeoutMs: settings.timeoutMs,
        expectedStatus: settings.expectedStatus,
        failureThreshold: settings.failureThreshold,
        recoveryThreshold: settings.recoveryThreshold,
        retentionDays: settings.retentionDays,
        sampleLimit: settings.sampleLimit,
        incidentLimit: settings.incidentLimit,
    }
}

/** The form of a host: the stored policy, or the defaults with the first exact domain. */
export function settingsFormSnapshot(view: HostPolicyView): SettingsFormSnapshot {
    return {
        values: settingsFormValues(startingSettings(view)),
        version: view.policy?.version ?? 'new',
        expectedVersion: view.policy?.version ?? null,
    }
}

/** Keep the form's saved and draft domains selectable when other options fill the list. */
export function settingsDomainOptions(
    eligible: readonly string[],
    saved: SettingsFormValue | undefined,
    draft: SettingsFormValue | undefined,
): string[] {
    let options = new Set(eligible.filter((domain) => domain.length <= legacyDomainOptionLength))
    // Keep a removed saved domain visible until the user picks a valid replacement.
    if (
        typeof saved === 'string' &&
        saved.length <= legacyDomainOptionLength &&
        /^[^\p{Cc}\p{Cs}]+$/u.test(saved) &&
        !options.has(saved)
    ) {
        options = new Set([saved, ...options])
    }
    const retained = new Set(
        [saved, draft].filter(
            (domain): domain is string => typeof domain === 'string' && options.has(domain),
        ),
    )
    let remaining = domainOptionLimit - retained.size
    return [...options].filter((domain) => {
        if (retained.has(domain)) return true
        if (remaining === 0) return false
        remaining -= 1
        return true
    })
}

/** The form values as the draft validation reads them: numbers as text, missing ones empty. */
export function settingsFormDraft(values: SettingsFormValues): DraftValues {
    const draft = draftValues({
        domain: typeof values.domain === 'string' ? values.domain : '',
        enabled: values.enabled === true,
        intervalSeconds: 0,
        timeoutMs: 0,
        expectedStatus: 0,
        failureThreshold: 0,
        recoveryThreshold: 0,
        retentionDays: 0,
        sampleLimit: 0,
        incidentLimit: 0,
    })
    const numbers = Object.fromEntries(
        numericSettings.map((name) => {
            const value = values[name]
            return [name, typeof value === 'number' && Number.isInteger(value) ? String(value) : '']
        }),
    )
    return { ...draft, ...numbers }
}
