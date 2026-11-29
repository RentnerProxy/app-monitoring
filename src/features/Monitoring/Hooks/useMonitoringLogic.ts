import { useCallback, useMemo, useState } from 'react'

import { readFrameTarget } from '@/lib/bridge/fragment.ts'
import { unavailableProblem } from '@/lib/bridge/problem.ts'
import { createTranslator, formattingLocale } from '@/lib/Language/translate.ts'
import { uiAccess } from '@/lib/monitoring/access.ts'

import type {
    MonitoringContextValue,
    MonitoringLogicResult,
    MonitoringView,
} from '../Types/monitoring.types.ts'
import { useBridgeContext } from './useBridgeContext.ts'

/**
 * The document: the bridge, the language, and which view the slot shows. The navigation page lists
 * the hosts and opens one in place; the `proxyHostTab` slot shows the host the platform passed.
 */
export function useMonitoringLogic(): MonitoringLogicResult {
    const { bridge, context, session, ready, language } = useBridgeContext()
    // The fragment never changes: the platform opens a new document for another slot or host.
    const [target] = useState(() => readFrameTarget(window.location.hash))
    const [selectedHost, setSelectedHost] = useState<string>()
    // The session in which the platform refused a save for a missing write permission.
    const [writeDeniedSession, setWriteDeniedSession] = useState<string>()
    const access = uiAccess(context?.permissionKeys)
    const locale = formattingLocale(context?.locale, language)
    const t = useMemo(() => createTranslator(language, locale), [language, locale])
    const dateTime = useMemo(
        () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }),
        [locale],
    )

    const call = useCallback(
        async (operationId: string, payload: Record<string, unknown>) => {
            const channel = bridge.current
            if (!channel || session === undefined) throw unavailableProblem()
            return channel.call(session, operationId, payload)
        },
        [bridge, session],
    )

    const monitoringContext = useMemo<MonitoringContextValue>(
        () => ({
            session,
            ready,
            call,
            t,
            language,
            locale,
            formatDateTime: (date) => (date ? dateTime.format(date) : '—'),
            canRead: access.read,
            writeGranted: access.write,
            canWrite:
                access.write &&
                (writeDeniedSession === undefined || writeDeniedSession !== session),
            denyWrite: () => setWriteDeniedSession(session),
        }),
        [
            session,
            ready,
            call,
            t,
            language,
            locale,
            dateTime,
            writeDeniedSession,
            access.read,
            access.write,
        ],
    )

    let view: MonitoringView = { kind: 'list' }
    if (target.slot === 'proxyHostTab') {
        view = target.hostId
            ? { kind: 'detail', hostId: target.hostId, embedded: true }
            : { kind: 'missingHost' }
    } else if (selectedHost) {
        view = { kind: 'detail', hostId: selectedHost, embedded: false }
    }

    return {
        state: {
            context: monitoringContext,
            slot: target.slot,
            view,
            toastLocale: language === 'de' ? 'de' : 'en',
            toastMessages: {
                regionLabel: t('toast.notification'),
                closeNotification: t('toast.dismiss'),
                copyError: t('toast.copyError'),
                errorCopied: t('toast.copied'),
            },
        },
        handler: {
            handleOpenHost: setSelectedHost,
            handleBack: () => setSelectedHost(undefined),
        },
    }
}
