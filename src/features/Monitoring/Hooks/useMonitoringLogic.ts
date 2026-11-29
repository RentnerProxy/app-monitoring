import { AppUiProblem } from '@rentnerproxy/app-ui'
import { useAppCall, useAppContext, useToast } from '@rentnerproxy/app-ui/react'
import { useCallback, useMemo, useState } from 'react'

import { readFrameTarget } from '@/lib/bridge/fragment.ts'
import { AppProblem, unavailableProblem } from '@/lib/bridge/problem.ts'
import { createTranslator, formattingLocale, resolveLanguage } from '@/lib/Language/translate.ts'
import { uiAccess } from '@/lib/monitoring/access.ts'

import type { MonitoringContextValue, MonitoringLogicResult } from '../Types/monitoring.types.ts'

/**
 * The document: the platform context, the language and the host of the row action. Every time the
 * platform opens a new bridge session, such as after it restored the frame, the queries start over.
 */
export function useMonitoringLogic(): MonitoringLogicResult {
    const context = useAppContext()
    const appCall = useAppCall()
    const appToast = useToast()
    // The fragment never changes: the platform opens a new document for another host.
    const [target] = useState(() => readFrameTarget(window.location.hash))
    const [sessions, setSessions] = useState(0)
    const [connected, setConnected] = useState(false)
    if (context !== undefined && !connected) {
        setConnected(true)
        setSessions((count) => count + 1)
    } else if (context === undefined && connected) {
        setConnected(false)
    }
    const session = context === undefined ? undefined : `session-${sessions}`
    // The session in which the platform refused a save for a missing write permission.
    const [writeDeniedSession, setWriteDeniedSession] = useState<string>()
    const access = uiAccess(context?.permissionKeys)
    const language = resolveLanguage(context?.locale)
    const locale = formattingLocale(context?.locale, language)
    const t = useMemo(() => createTranslator(language, locale), [language, locale])

    const call = useCallback(
        async (operationId: string, payload: Record<string, unknown>) => {
            try {
                return await appCall(operationId, payload)
            } catch (error) {
                if (error instanceof AppUiProblem)
                    throw new AppProblem(error.status, error.code, error.message)
                throw unavailableProblem()
            }
        },
        [appCall],
    )

    const monitoringContext = useMemo<MonitoringContextValue>(
        () => ({
            session,
            ready: context?.ready === true,
            call,
            toast: appToast,
            t,
            language,
            locale,
            canRead: access.read,
            writeGranted: access.write,
            canWrite:
                access.write &&
                (writeDeniedSession === undefined || writeDeniedSession !== session),
            denyWrite: () => setWriteDeniedSession(session),
        }),
        [
            session,
            context?.ready,
            call,
            appToast,
            t,
            language,
            locale,
            writeDeniedSession,
            access.read,
            access.write,
        ],
    )

    return {
        state: {
            context: monitoringContext,
            hostId: target.slot === 'proxyHostTab' ? target.hostId : undefined,
        },
    }
}
