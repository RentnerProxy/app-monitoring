import { toast } from '@rentnerkev/toasts'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import { isAccessDenied, problemFeedback } from '@/lib/monitoring/feedback.ts'
import { readOverviewPages, ReadRevokedError, summarize } from '@/lib/monitoring/overview.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { HostListLogicResult } from '../Types/host-list.types.ts'

const { overviewPageLimit, overviewMaxPages, overviewRefreshMs } = MONITORING_UI

/**
 * Every host the platform lets this user see, with its state, refreshed every 30 s. The platform
 * filters each page per user, so the summary counts only what arrived.
 */
export function useHostListLogic(): HostListLogicResult {
    const { session, ready, call, t, canRead } = useMonitoringContext()
    // The running page loop asks this before each page: disabling the query does not stop it.
    const readable = useRef(canRead)
    useLayoutEffect(() => {
        readable.current = canRead
    }, [canRead])
    const query = useQuery({
        queryKey: ['overview', session],
        queryFn: () =>
            readOverviewPages({
                call: (payload) => call('get-overview', payload),
                canRead: () => readable.current,
                pageLimit: overviewPageLimit,
                maxPages: overviewMaxPages,
            }),
        // Without monitoring-read the platform would refuse every page: no read at all.
        enabled: ready && session !== undefined && canRead,
        // A denied read stops polling until a new session starts the query again.
        refetchInterval: (current) =>
            isAccessDenied(current.state.error) ? false : overviewRefreshMs,
        refetchOnWindowFocus: (current) => !isAccessDenied(current.state.error),
    })
    const denied = !canRead || isAccessDenied(query.error)
    // A read stopped because the keys took read access away is no failure: it reads again later.
    const failed = query.isError && !(query.error instanceof ReadRevokedError)
    const failing = failed && !denied
    const announceFailure = useEffectEvent(() => {
        const feedback = problemFeedback(query.error, 'load')
        toast.error(t('monitoring.hostsLoadError'), { title: t(feedback.title) })
    })
    useEffect(() => {
        if (failing) announceFailure()
    }, [failing, query.errorUpdatedAt])

    const hosts = denied ? [] : (query.data ?? [])
    const totals = query.data && !denied ? summarize(query.data) : undefined
    const loading = ready && !denied && query.data === undefined && !failed
    return {
        state: {
            title: t('hostMonitoring.action'),
            summary: totals ? t('monitoring.summary', { ...totals }) : undefined,
            status: denied
                ? t('hostMonitoring.permissionDenied')
                : !ready
                  ? t('monitoring.waiting')
                  : loading
                    ? t('monitoring.hostsLoading')
                    : failed && !query.data
                      ? t('monitoring.hostsLoadError')
                      : '',
            hosts,
            empty: ready && !denied && !loading && !failed && hosts.length === 0,
        },
    }
}
