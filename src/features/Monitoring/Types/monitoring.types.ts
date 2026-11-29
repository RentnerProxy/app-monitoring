import type { FrameSlot } from '@/lib/bridge/fragment.ts'
import type { Language, Translate } from '@/lib/Language/Types/language.types.ts'

/** What every part of the UI needs from the host: the session, the operations and the language. */
export interface MonitoringContextValue {
    /** The bridge session; a new session starts every query again. */
    readonly session: string | undefined
    /** The host reported the app ready, so operations may be called. */
    readonly ready: boolean
    readonly call: (operationId: string, payload: Record<string, unknown>) => Promise<unknown>
    readonly t: Translate
    readonly language: Language
    /** The host locale that formats dates and numbers. */
    readonly locale: string
    readonly formatDateTime: (date: Date | null) => string
    /** The user's permission keys allow reading monitoring: without them, no read is made. */
    readonly canRead: boolean
    /** The user's permission keys allow changing a policy; true while the host sends no keys. */
    readonly writeGranted: boolean
    /**
     * Whether the user may change settings: granted by the keys, and not refused by the platform.
     * A save refused with 403 turns the session read-only, which also covers a host without keys.
     */
    readonly canWrite: boolean
    readonly denyWrite: () => void
}

export type MonitoringView =
    | { readonly kind: 'list' }
    | { readonly kind: 'detail'; readonly hostId: string; readonly embedded: boolean }
    | { readonly kind: 'missingHost' }

export interface MonitoringLogicResult {
    readonly state: {
        readonly context: MonitoringContextValue
        readonly slot: FrameSlot
        readonly view: MonitoringView
        readonly toastLocale: 'de' | 'en'
        readonly toastMessages: {
            readonly regionLabel: string
            readonly closeNotification: string
            readonly copyError: string
            readonly errorCopied: string
        }
    }
    readonly handler: {
        readonly handleOpenHost: (hostId: string) => void
        readonly handleBack: () => void
    }
}
