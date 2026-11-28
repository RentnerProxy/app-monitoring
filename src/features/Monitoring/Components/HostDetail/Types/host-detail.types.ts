import type { KeyboardEvent, RefObject } from 'react'

import type {
    DraftErrors,
    DraftValues,
    NumericSetting,
} from '@/lib/monitoring/Types/policy-form.types.ts'
import type {
    CheckSlot,
    HistoryCursor,
    HistoryPeriod,
    HistoryStatus,
    HistoryView,
    HostPolicyView,
    OutageView,
    PolicyView,
    SampleView,
} from '@/lib/monitoring/Types/views.types.ts'

export interface HostDetailProps {
    readonly hostId: string
    /** Shown in the platform's `proxyHostTab` slot, which already names the host. */
    readonly embedded: boolean
    readonly onBack: (() => void) | undefined
}

export type HostDetailTab = 'overview' | 'settings'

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

export interface HostDetailState {
    readonly id: string
    readonly title: string
    readonly domains: readonly string[]
    readonly tab: HostDetailTab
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
        readonly slots: readonly CheckSlot<SampleView>[]
        readonly status: HistoryStatus
        readonly period: HistoryPeriod
        readonly more: boolean
        readonly loadingMore: boolean
        readonly capped: boolean
    }
    readonly form: {
        readonly values: DraftValues
        /** The translated error of each invalid field. */
        readonly errorMessages: Partial<Record<keyof DraftErrors, string>>
        readonly domainOptions: readonly string[]
        readonly eligibleDomains: readonly string[]
        readonly numericFields: readonly NumericField[]
        readonly ready: boolean
        readonly dirty: boolean
        readonly valid: boolean
        readonly conflict: boolean
        readonly pending: boolean
        readonly canSave: boolean
    }
}

export interface HostDetailHandler {
    readonly handleTab: (tab: HostDetailTab) => void
    readonly handleTabKey: (event: KeyboardEvent<HTMLButtonElement>) => void
    readonly handleConfigure: () => void
    readonly handleStatus: (value: string) => void
    readonly handlePeriod: (value: string) => void
    readonly handleLoadOlder: () => void
    readonly handleDomain: (value: string) => void
    readonly handleEnabled: (value: boolean) => void
    readonly handleNumber: (name: NumericSetting, value: string) => void
    readonly handleDiscard: () => void
    /** Save from a button: the sandbox of the app document blocks form submission. */
    readonly handleSave: () => void
}

export interface HostDetailLogicResult {
    readonly state: HostDetailState
    readonly handler: HostDetailHandler
    readonly refs: {
        readonly tabs: Readonly<Record<HostDetailTab, RefObject<HTMLButtonElement | null>>>
    }
}

export interface DetailSectionProps {
    readonly state: HostDetailState
    readonly handler: HostDetailHandler
}
