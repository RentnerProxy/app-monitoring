import { toast } from '@rentnerkev/toasts'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useEffectEvent } from 'react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import { isAccessDenied, problemFeedback } from '@/lib/monitoring/feedback.ts'
import { readOverviewPage, summarize } from '@/lib/monitoring/overview.ts'
import type { OverviewHost } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { HostListLogicResult } from '../Types/host-list.types.ts'

const { overviewPageLimit, overviewMaxPages, overviewRefreshMs } = MONITORING_UI

/**
 * Every host the platform lets this user see, with its state, refreshed every 30 s. The platform
 * filters each page per user, so the summary counts only what arrived.
 */
export function useHostListLogic(): HostListLogicResult {
    const { session, ready, call, t, canRead } = useMonitoringContext()
    const query = useQuery({
        queryKey: ['overview', session],
        queryFn: async () => {
            let hosts: OverviewHost[] = []
            let cursor: string | undefined
            let restarted = false
            for (let page = 0; page < overviewMaxPages; page += 1) {
                let result
                try {
                    result = readOverviewPage(
                        await call('get-overview', {
                            limit: overviewPageLimit,
                            ...(cursor !== undefined && { cursor }),
                        }),
                    )
                    if (!result) throw new Error('Unexpected overview')
                } catch (error) {
                    // A cursor the app no longer accepts, for example after a restart: start over once.
                    if (cursor === undefined || restarted || isAccessDenied(error)) throw error
                    restarted = true
                    hosts = []
                    cursor = undefined
                    page = -1
                    continue
                }
                hosts.push(...result.hosts)
                if (result.nextCursor === null) return hosts
                cursor = result.nextCursor
            }
            // More pages than the page limit: show what was read.
            return hosts
        },
        // Without monitoring-read the platform would refuse every page: no read at all.
        enabled: ready && session !== undefined && canRead,
        // A denied read stops polling until a new session starts the query again.
        refetchInterval: (current) =>
            isAccessDenied(current.state.error) ? false : overviewRefreshMs,
        refetchOnWindowFocus: (current) => !isAccessDenied(current.state.error),
    })
    const denied = !canRead || isAccessDenied(query.error)
    const failing = query.isError && !denied
    const announceFailure = useEffectEvent(() => {
        const feedback = problemFeedback(query.error, 'load')
        toast.error(t('monitoring.hostsLoadError'), { title: t(feedback.title) })
    })
    useEffect(() => {
        if (failing) announceFailure()
    }, [failing, query.errorUpdatedAt])

    const hosts = denied ? [] : (query.data ?? [])
    const totals = query.data && !denied ? summarize(query.data) : undefined
    const loading = ready && !denied && query.isPending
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
                    : query.isError && !query.data
                      ? t('monitoring.hostsLoadError')
                      : '',
            hosts,
            empty: ready && !denied && !loading && !query.isError && hosts.length === 0,
        },
    }
}
