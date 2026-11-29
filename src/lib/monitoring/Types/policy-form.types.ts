import type { HostPolicyView } from './views.types.ts'

export type NumericSetting =
    | 'intervalSeconds'
    | 'timeoutMs'
    | 'expectedStatus'
    | 'failureThreshold'
    | 'recoveryThreshold'
    | 'retentionDays'
    | 'sampleLimit'
    | 'incidentLimit'

/** The editable settings. Numbers stay text while the user types them. */
export type DraftValues = {
    readonly domain: string
    readonly enabled: boolean
} & { readonly [Name in NumericSetting]: string }

export type DraftField = keyof DraftValues

export type DraftError =
    | { readonly kind: 'range'; readonly min: number; readonly max: number }
    | { readonly kind: 'timeoutTooHigh'; readonly max: number }
    | { readonly kind: 'domain' }

export type DraftErrors = Partial<Record<'domain' | NumericSetting, DraftError>>

/** The settings draft of one host and the policy version it started from. */
export interface PolicyDraft {
    /** The session and host the draft belongs to, or null before the first policy arrived. */
    readonly owner: string | null
    /** The policy version a save replaces: optimistic concurrency on `expectedVersion`. */
    readonly baseVersion: string | null
    /** The values the draft started from; the draft is dirty when it differs. */
    readonly saved: DraftValues
    readonly values: DraftValues
    /** The policy changed elsewhere while the draft was dirty: saving waits for a discard. */
    readonly conflict: boolean
    readonly ready: boolean
    /** How many dirty drafts were discarded because write access went away; each is announced. */
    readonly revocations: number
}

export type DraftEvent =
    | { readonly type: 'sync'; readonly owner: string; readonly view: HostPolicyView }
    | { readonly type: 'edit'; readonly field: 'domain'; readonly value: string }
    | { readonly type: 'edit'; readonly field: 'enabled'; readonly value: boolean }
    | { readonly type: 'edit'; readonly field: NumericSetting; readonly value: string }
    | { readonly type: 'discard'; readonly view: HostPolicyView }
    /** A save finished; it resets only the draft it was started from. */
    | { readonly type: 'saved'; readonly owner: string | null; readonly view: HostPolicyView }
    | { readonly type: 'clear' }
    /** Write access went away: a dirty draft is discarded to the latest policy, or erased. */
    | { readonly type: 'revoke'; readonly view: HostPolicyView | undefined }
