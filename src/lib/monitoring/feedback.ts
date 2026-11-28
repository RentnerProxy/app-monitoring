import { AppProblem } from '@/lib/bridge/problem.ts'
import type { TranslationKey } from '@/lib/Language/Types/language.types.ts'

export interface Feedback {
    readonly severity: 'error' | 'warning'
    readonly title: TranslationKey
    readonly content: TranslationKey
}

/** Why a save answered 409: the policy changed under the draft, or the app refused the change. */
export class SaveRejectedError extends Error {
    constructor(
        readonly reason: 'conflict' | 'refused',
        options?: ErrorOptions,
    ) {
        super(`Save ${reason}`, options)
        this.name = 'SaveRejectedError'
    }
}

/** A read was refused by the platform: the user may not see this host's monitoring. */
export function isAccessDenied(error: unknown) {
    return error instanceof AppProblem && (error.status === 401 || error.status === 403)
}

/**
 * The session whose reads the platform denied. One denied read latches the whole host view of
 * that session; a new session starts unlatched, and before a denial nothing is latched.
 */
export function deniedSession(
    latched: string | undefined,
    session: string | undefined,
    errors: readonly unknown[],
): string | undefined {
    if (session !== undefined && latched !== session && errors.some(isAccessDenied)) return session
    return latched
}

/**
 * The toast for a failed read or save. The platform answers with its own problem codes, so the
 * status decides: 403 is a missing permission, 404 an unknown host, 429 too many requests, and
 * everything else an unavailable app.
 */
export function problemFeedback(error: unknown, action: 'load' | 'save'): Feedback {
    if (error instanceof SaveRejectedError && error.reason === 'refused') {
        return { severity: 'error', title: 'toast.titles.error', content: 'monitoring.refused' }
    }
    const status = error instanceof AppProblem ? error.status : undefined
    switch (status) {
        case 403:
            return {
                severity: 'error',
                title: 'toast.titles.error',
                content:
                    action === 'save'
                        ? 'monitoring.writeDenied'
                        : 'hostMonitoring.permissionDenied',
            }
        case 404:
            return {
                severity: 'error',
                title: 'toast.titles.error',
                content: 'monitoring.hostNotFound',
            }
        case 400:
            return {
                severity: 'error',
                title: 'toast.titles.error',
                content: action === 'save' ? 'hostMonitoring.invalid' : 'hostMonitoring.loadError',
            }
        case 429:
            return {
                severity: 'warning',
                title: 'toast.titles.warning',
                content: 'monitoring.rateLimited',
            }
        default:
            return {
                severity: 'error',
                title: 'hostMonitoring.appUnavailable',
                content:
                    action === 'save' ? 'hostMonitoring.saveError' : 'hostMonitoring.loadError',
            }
    }
}
