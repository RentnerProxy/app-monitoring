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

export type DraftError =
    | { readonly kind: 'range'; readonly min: number; readonly max: number }
    | { readonly kind: 'timeoutTooHigh'; readonly max: number }
    | { readonly kind: 'domain' }

export type DraftErrors = Partial<Record<'domain' | NumericSetting, DraftError>>
