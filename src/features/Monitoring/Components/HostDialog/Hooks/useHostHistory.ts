import { useInfiniteQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import { hasProblemStatus } from '@/lib/bridge/problem.ts'
import { isAccessDenied } from '@/lib/monitoring/feedback.ts'
import { monitoringSince } from '@/lib/monitoring/presentation.ts'
import { readHistory } from '@/lib/monitoring/responses.ts'
import type { HistoryPeriod, HistoryStatus } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { HistoryPage, HistoryPageParam } from '../Types/host-dialog.types.ts'

const { historyPageLimit, historyLoadedLimit, pollIntervalMs } = MONITORING_UI

/**
 * The checks and outages of one host in pages of 100, at most 300, filtered by status and period
 * on the server. Every page of one window keeps the `since` of its first page, so loading older
 * checks continues the same window; a refresh starts the window again from now.
 */
export function useHostHistory({
    hostId,
    enabled,
    latched,
}: {
    hostId: string
    enabled: boolean
    /** A read of this session was denied: no polling and no focus refetch. */
    latched: boolean
}) {
    const { session, call } = useMonitoringContext()
    const [status, setStatus] = useState<HistoryStatus>('all')
    const [period, setPeriod] = useState<HistoryPeriod>('recent')
    const query = useInfiniteQuery({
        queryKey: ['history', session, hostId, status, period],
        initialPageParam: undefined as HistoryPageParam | undefined,
        queryFn: async ({ pageParam }): Promise<HistoryPage> => {
            const since = pageParam ? pageParam.since : monitoringSince(period, Date.now())
            const history = readHistory(
                await call('get-host-history', {
                    hostId,
                    status,
                    limit: historyPageLimit,
                    ...(since !== undefined && { since }),
                    ...(pageParam && { before: pageParam.before }),
                }),
            )
            return { ...history, since }
        },
        getNextPageParam: (page, pages) =>
            pages.length * historyPageLimit < historyLoadedLimit && page.nextCursor
                ? { before: page.nextCursor, since: page.since }
                : undefined,
        enabled,
        refetchInterval: latched ? false : pollIntervalMs,
        refetchOnWindowFocus: !latched,
        retry: (count, error) =>
            !isAccessDenied(error) && !hasProblemStatus(error, 404) && count < 3,
    })
    const pages = query.data?.pages
    const samples = useMemo(
        () => pages?.flatMap((page) => page.samples).slice(0, historyLoadedLimit) ?? [],
        [pages],
    )
    // Every page repeats the outages of the window; the first page has the newest list.
    const outages = pages?.[0]?.outages ?? []
    const lastPage = pages?.at(-1)
    return {
        query,
        status,
        period,
        setStatus,
        setPeriod,
        samples,
        outages,
        capped:
            pages !== undefined &&
            pages.length * historyPageLimit >= historyLoadedLimit &&
            Boolean(lastPage?.nextCursor),
    }
}
