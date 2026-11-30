import type { Language, Translate } from '@/lib/Language/Types/language.types.ts'

/** A toast the platform shows for the app, titled with the app's name. */
export interface MonitoringToast {
    readonly tone: 'success' | 'error' | 'info' | 'warning'
    readonly heading: string
    readonly text: string
}

/** What every part of the UI needs from the platform: the session, the operations and the language. */
export interface MonitoringContextValue {
    /** The bridge session; a new session starts every query again. */
    readonly session: string | undefined
    /** The platform reported the app ready, so operations may be called. */
    readonly ready: boolean
    readonly call: (operationId: string, payload: Record<string, unknown>) => Promise<unknown>
    readonly toast: (toast: MonitoringToast) => void
    readonly t: Translate
    readonly language: Language
    /** The platform locale that formats dates and numbers. */
    readonly locale: string
    /** The user's permission keys allow reading monitoring: without them, no read is made. */
    readonly canRead: boolean
    /** The user's permission keys allow changing a policy. */
    readonly writeGranted: boolean
    /**
     * Whether the user may change settings: granted by the keys, and not refused by the platform.
     * A save refused with 403 turns the session read-only.
     */
    readonly canWrite: boolean
    readonly denyWrite: () => void
}

export interface MonitoringLogicResult {
    readonly state: {
        readonly context: MonitoringContextValue
        /** The proxy host the platform opened the dialog for, when it passed a valid one. */
        readonly hostId: string | undefined
    }
}
