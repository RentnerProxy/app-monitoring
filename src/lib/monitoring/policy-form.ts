import { MONITORING_BOUNDS, MONITORING_DEFAULTS, PROBE_TIMEOUT_MAX_MS } from './config.ts'
import type { MonitoringSettings } from './settings.ts'
import type {
    DraftErrors,
    DraftEvent,
    DraftValues,
    NumericSetting,
    PolicyDraft,
} from './Types/policy-form.types.ts'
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

export function isDraftValid(values: DraftValues, domains: readonly string[]) {
    return Object.keys(validateDraft(values, domains)).length === 0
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

export function emptyDraft(): PolicyDraft {
    const values = draftValues({ ...MONITORING_DEFAULTS, domain: '' })
    return {
        owner: null,
        baseVersion: null,
        saved: values,
        values,
        conflict: false,
        ready: false,
        revocations: 0,
    }
}

export function isDraftDirty(draft: PolicyDraft) {
    return (
        draft.values.domain !== draft.saved.domain ||
        draft.values.enabled !== draft.saved.enabled ||
        numericSettings.some((name) => draft.values[name].trim() !== draft.saved[name])
    )
}

function startDraft(owner: string | null, view: HostPolicyView): PolicyDraft {
    const values = draftValues(startingSettings(view))
    return {
        owner,
        baseVersion: view.policy?.version ?? null,
        saved: values,
        values,
        conflict: false,
        ready: true,
        revocations: 0,
    }
}

/**
 * The draft for the latest policy and the user's access while rendering. Losing write access
 * discards a dirty draft before a lost read erases it, so the discard is counted (and announced)
 * also when both go in the same context update.
 */
export function followPolicy(
    draft: PolicyDraft,
    {
        owner,
        view,
        denied,
        writable,
    }: { owner: string; view: HostPolicyView | undefined; denied: boolean; writable: boolean },
): PolicyDraft {
    let next = draft
    if (!writable) next = reduceDraft(next, { type: 'revoke', view: denied ? undefined : view })
    if (denied) return reduceDraft(next, { type: 'clear' })
    return view ? reduceDraft(next, { type: 'sync', owner, view }) : next
}

/**
 * The next draft. A newer policy replaces a clean draft; a dirty draft keeps its edits and its
 * base version, and a policy that changed under it becomes a conflict until the user discards.
 */
export function reduceDraft(draft: PolicyDraft, event: DraftEvent): PolicyDraft {
    const next = nextDraft(draft, event)
    // Every draft keeps the count of discarded drafts, so a later reset cannot hide one.
    if (next === draft) return draft
    const revocations = draft.revocations + (event.type === 'revoke' ? 1 : 0)
    return next.revocations === revocations ? next : { ...next, revocations }
}

function nextDraft(draft: PolicyDraft, event: DraftEvent): PolicyDraft {
    switch (event.type) {
        case 'sync': {
            const version = event.view.policy?.version ?? null
            if (draft.owner === event.owner) {
                if (isDraftDirty(draft)) {
                    return !draft.conflict && draft.baseVersion !== version
                        ? { ...draft, conflict: true }
                        : draft
                }
                if (draft.baseVersion === version) return draft
            }
            return startDraft(event.owner, event.view)
        }
        case 'edit':
            if (!draft.ready) return draft
            return { ...draft, values: { ...draft.values, [event.field]: event.value } }
        case 'discard':
            return startDraft(draft.owner, event.view)
        case 'saved':
            // A save of another session or host must not replace the draft that is open now.
            return event.owner === draft.owner ? startDraft(draft.owner, event.view) : draft
        case 'clear':
            return draft.owner === null ? draft : emptyDraft()
        case 'revoke':
            if (!isDraftDirty(draft)) return draft
            return event.view ? startDraft(draft.owner, event.view) : emptyDraft()
        default: {
            const unexpected: never = event
            throw new Error('Unexpected draft event', { cause: unexpected })
        }
    }
}
