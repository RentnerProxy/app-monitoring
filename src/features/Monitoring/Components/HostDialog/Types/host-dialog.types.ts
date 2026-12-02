import type { NumericSetting } from '@/lib/monitoring/Types/policy-form.types.ts'
import type {
    HistoryCursor,
    HistoryPeriod,
    HistoryStatus,
    HistoryView,
    HostPolicyView,
    OutageView,
    PolicyView,
    SampleView,
} from '@/lib/monitoring/Types/views.types.ts'
import type { SettingsFormValues } from '@/lib/monitoring/settings-form.ts'

export interface HostDialogProps {
    readonly hostId: string
}

export type HostDialogTab = 'overview' | 'settings'

export interface HistoryPageParam {
    readonly before: HistoryCursor
    readonly since: string | undefined
}

export interface HistoryPage extends HistoryView {
    readonly since: string | undefined
}

export interface NumericField {
    readonly name: NumericSetting
    readonly min: number
    readonly max: number
}

export interface HostDialogState {
    readonly domainDescription: string
    readonly tab: HostDialogTab
    readonly waiting: boolean
    readonly denied: boolean
    readonly notFound: boolean
    readonly loading: boolean
    readonly loadError: boolean
    readonly policy: PolicyView | null
    readonly view: HostPolicyView | undefined
    readonly canWrite: boolean
    readonly history: {
        readonly loading: boolean
        readonly error: boolean
        readonly samples: readonly SampleView[]
        readonly outages: readonly OutageView[]
        readonly status: HistoryStatus
        readonly period: HistoryPeriod
        readonly more: boolean
        readonly loadingMore: boolean
        readonly capped: boolean
    }
    readonly form: {
        /** The saved values the platform's form starts from, and their version. */
        readonly values: SettingsFormValues
        readonly version: string
        /** The translated error of each invalid field of the current draft. */
        readonly errors: Readonly<Partial<Record<string, string>>>
        readonly domainOptions: readonly string[]
        readonly useDomainTextField: boolean
        readonly eligibleDomains: readonly string[]
        readonly numericFields: readonly NumericField[]
        /** The policy changed while the user edited: the draft stays until the user discards it. */
        readonly conflict: boolean
        readonly pending: boolean
    }
}

export interface HostDialogHandler {
    readonly handleTab: (tab: string) => void
    readonly handleConfigure: () => void
    readonly handleStatus: (value: string | null) => void
    readonly handlePeriod: (value: string | null) => void
    readonly handleLoadOlder: () => void
    readonly handleFormChange: (detail: {
        readonly values: SettingsFormValues
        readonly dirty: boolean
    }) => void
    readonly handleSubmit: (detail: {
        readonly values: SettingsFormValues
        readonly version: string
    }) => void
}

export interface HostDialogLogicResult {
    readonly state: HostDialogState
    readonly handler: HostDialogHandler
}

export interface HostDialogSectionProps {
    readonly state: HostDialogState
    readonly handler: HostDialogHandler
}
