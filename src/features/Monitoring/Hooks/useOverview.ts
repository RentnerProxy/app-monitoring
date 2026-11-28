import { toast } from '@rentnerkev/toasts'
import { useEffect, useEffectEvent, useState } from 'react'

import { copy } from '../copy.ts'
import { readOverviewPage, type OverviewHost, type OverviewTotals } from '../overview.ts'
import { useBridgeContext } from './useBridgeContext.ts'

/** Pages of 100 hosts; an installation is sized for 1,000. */
const maxPages = 12
const refreshMs = 30_000

interface Overview {
    session: string
    hosts: OverviewHost[]
    totals: OverviewTotals
}

/** Read every host with its state while the app is ready, and keep it current. */
export function useOverview() {
    const { bridge, session, ready, language } = useBridgeContext()
    const [overview, setOverview] = useState<Overview>()
    const [failedSession, setFailedSession] = useState<string>()
    const labels = copy[language]
    const reportError = useEffectEvent(() => {
        toast.error(labels.loadError, { title: labels.errorTitle })
    })

    useEffect(() => {
        const channel = bridge.current
        if (!ready || session === undefined || !channel) return
        let active = true
        const load = async () => {
            try {
                const hosts: OverviewHost[] = []
                let cursor: string | undefined
                let totals: OverviewTotals | undefined
                for (let page = 0; page < maxPages; page += 1) {
                    const result = readOverviewPage(
                        await channel.call(session, 'get-overview', {
                            limit: 100,
                            ...(cursor !== undefined && { cursor }),
                        }),
                    )
                    if (!result) throw new Error('Unexpected overview')
                    hosts.push(...result.hosts)
                    totals = result.totals
                    if (result.nextCursor === null) break
                    cursor = result.nextCursor
                }
                if (active && totals && channel.isCurrent(session)) {
                    setOverview({ session, hosts, totals })
                    setFailedSession(undefined)
                }
            } catch {
                if (active && channel.isCurrent(session)) {
                    setFailedSession(session)
                    reportError()
                }
            }
        }
        void load()
        const timer = setInterval(() => void load(), refreshMs)
        return () => {
            active = false
            clearInterval(timer)
        }
    }, [bridge, ready, session])

    const current = overview?.session === session ? overview : undefined
    return {
        language,
        labels,
        ready,
        hosts: current?.hosts ?? [],
        totals: current?.totals,
        loading: ready && current === undefined && failedSession !== session,
        failed: failedSession === session && current === undefined,
    }
}
