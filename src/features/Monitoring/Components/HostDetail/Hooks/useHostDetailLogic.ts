import { toast } from '@rentnerkev/toasts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import { hasProblemStatus } from '@/lib/bridge/problem.ts'
import {
    isAccessDenied,
    problemFeedback,
    SaveRejectedError,
    type Feedback,
} from '@/lib/monitoring/feedback.ts'
import {
    draftSettings,
    eligibleDomains,
    numericSettings,
    savableRange,
} from '@/lib/monitoring/policy-form.ts'
import { monitoringCheckSlots } from '@/lib/monitoring/presentation.ts'
import { readHostPolicy } from '@/lib/monitoring/responses.ts'
import type { MonitoringSettings } from '@/lib/monitoring/settings.ts'
import type { DraftError } from '@/lib/monitoring/Types/policy-form.types.ts'
import type { HistoryPeriod, HistoryStatus } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type {
    HostDetailLogicResult,
    HostDetailProps,
    HostDetailTab,
} from '../Types/host-detail.types.ts'
import { useHostHistory } from './useHostHistory.ts'
import { usePolicyDraft } from './usePolicyDraft.ts'

const statuses: readonly string[] = [
    'all',
    'healthy',
    'unhealthy',
    'unknown',
] satisfies HistoryStatus[]
const periods: readonly string[] = ['recent', 'hour', 'day', 'week'] satisfies HistoryPeriod[]
const numericFields = numericSettings.map((name) => {
    const [min, max] = savableRange(name)
    return { name, min, max }
})

function isStatus(value: string): value is HistoryStatus {
    return statuses.includes(value)
}

function isPeriod(value: string): value is HistoryPeriod {
    return periods.includes(value)
}

/**
 * One host's monitoring: the current state, the Overview tab with its history and the Settings tab
 * with the policy draft. Everything refreshes every 15 s until the platform denies a read.
 */
export function useHostDetailLogic({
    hostId,
}: Pick<HostDetailProps, 'hostId'>): HostDetailLogicResult {
    const { session, ready, call, t, canWrite, denyWrite } = useMonitoringContext()
    const queryClient = useQueryClient()
    const id = useId()
    const [tab, setTab] = useState<HostDetailTab>('overview')
    const overviewTab = useRef<HTMLButtonElement>(null)
    const settingsTab = useRef<HTMLButtonElement>(null)
    const policyKey = useMemo(() => ['policy', session, hostId] as const, [session, hostId])

    const policyQuery = useQuery({
        queryKey: policyKey,
        queryFn: async () => readHostPolicy(await call('get-host-policy', { hostId })),
        enabled: ready && session !== undefined,
        // A denied read stops polling until a new session starts the query again.
        refetchInterval: (current) =>
            isAccessDenied(current.state.error) ? false : MONITORING_UI.pollIntervalMs,
        refetchOnWindowFocus: (current) => !isAccessDenied(current.state.error),
        retry: (count, error) =>
            !isAccessDenied(error) && !hasProblemStatus(error, 404) && count < 3,
    })
    const policyDenied = isAccessDenied(policyQuery.error)
    const history = useHostHistory({
        hostId,
        enabled: ready && session !== undefined && !policyDenied,
    })
    // A denied read latches until a new session: the queries stop, so the error stays.
    const denied = policyDenied || isAccessDenied(history.query.error)
    const view = denied ? undefined : policyQuery.data
    const { draft, dirty, errors, valid, dispatch } = usePolicyDraft({
        owner: `${session}:${hostId}`,
        view,
        denied,
    })

    const announce = (feedback: Feedback) => {
        const show = feedback.severity === 'warning' ? toast.warning : toast.error
        show(t(feedback.content), { title: t(feedback.title) })
    }

    const save = useMutation({
        mutationFn: async (input: {
            expectedVersion: string | null
            settings: MonitoringSettings
        }) => {
            try {
                return readHostPolicy(await call('save-host-policy', { hostId, ...input }))
            } catch (error) {
                if (!hasProblemStatus(error, 409)) throw error
                // The platform answers every app 409 alike: only a newer version is a conflict.
                const latest = await policyQuery.refetch()
                if (latest.isError) throw error
                const version = latest.data?.policy?.version ?? null
                throw new SaveRejectedError(
                    version === input.expectedVersion ? 'refused' : 'conflict',
                    { cause: error },
                )
            }
        },
        onSuccess: async (saved) => {
            dispatch({ type: 'saved', view: saved })
            queryClient.setQueryData(policyKey, saved)
            toast.success(t('hostMonitoring.saved'), { title: t('toast.titles.success') })
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['history', session, hostId] }),
                queryClient.invalidateQueries({ queryKey: ['overview', session] }),
            ])
        },
        onError: (error) => {
            // The draft announces a conflict itself once the newer policy arrives.
            if (error instanceof SaveRejectedError && error.reason === 'conflict') return
            if (hasProblemStatus(error, 403)) denyWrite()
            announce(problemFeedback(error, 'save'))
        },
    })

    const failing =
        policyQuery.isError &&
        policyQuery.data === undefined &&
        !denied &&
        !hasProblemStatus(policyQuery.error, 404)
    const announceLoadError = useEffectEvent(() =>
        announce(problemFeedback(policyQuery.error, 'load')),
    )
    useEffect(() => {
        if (failing) announceLoadError()
    }, [failing])

    const errorMessage = (error: DraftError) => {
        switch (error.kind) {
            case 'domain':
                return t('monitoring.domainInvalid')
            case 'timeoutTooHigh':
                return t('monitoring.timeoutTooHigh', { max: error.max })
            case 'range':
                return t('monitoring.fieldRange', { min: error.min, max: error.max })
        }
    }
    const samples = history.samples
    const slots = useMemo(() => monitoringCheckSlots(samples), [samples])
    const domains = view?.domains ?? []
    const eligible = eligibleDomains(domains)
    const storedDomain = view?.policy?.settings.domain
    const pending = save.isPending

    const selectTab = (next: HostDetailTab) => {
        setTab(next)
        const button = next === 'overview' ? overviewTab : settingsTab
        button.current?.focus()
    }

    return {
        state: {
            id,
            title: view?.hostname ?? hostId,
            domains,
            tab,
            waiting: !ready,
            denied,
            notFound: hasProblemStatus(policyQuery.error, 404) && policyQuery.data === undefined,
            loading: ready && !denied && policyQuery.isPending,
            loadError: failing,
            policy: view?.policy ?? null,
            view,
            canWrite,
            history: {
                loading: history.query.isPending,
                error: history.query.isError && history.query.data === undefined,
                samples,
                outages: history.outages,
                slots,
                status: history.status,
                period: history.period,
                more: Boolean(history.query.hasNextPage),
                loadingMore: history.query.isFetchingNextPage,
                capped: history.capped,
            },
            form: {
                values: draft.values,
                errorMessages: Object.fromEntries(
                    Object.entries(errors).map(([field, error]) => [field, errorMessage(error)]),
                ),
                // A stored domain the host no longer has stays selectable, so the notice can name it.
                domainOptions:
                    storedDomain && !eligible.includes(storedDomain)
                        ? [storedDomain, ...eligible]
                        : eligible,
                eligibleDomains: eligible,
                numericFields,
                ready: draft.ready,
                dirty,
                valid,
                conflict: draft.conflict,
                pending,
                canSave: canWrite && draft.ready && dirty && valid && !draft.conflict && !pending,
            },
        },
        handler: {
            handleTab: setTab,
            handleTabKey: (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                if (event.key === 'Home') selectTab('overview')
                else if (event.key === 'End') selectTab('settings')
                else selectTab(tab === 'overview' ? 'settings' : 'overview')
            },
            handleConfigure: () => selectTab('settings'),
            handleStatus: (value) => {
                if (isStatus(value)) history.setStatus(value)
            },
            handlePeriod: (value) => {
                if (isPeriod(value)) history.setPeriod(value)
            },
            handleLoadOlder: () => {
                if (!history.query.hasNextPage || history.query.isFetchingNextPage) return
                void history.query.fetchNextPage().catch(() => undefined)
            },
            handleDomain: (value) => dispatch({ type: 'edit', field: 'domain', value }),
            handleEnabled: (value) => dispatch({ type: 'edit', field: 'enabled', value }),
            handleNumber: (name, value) => dispatch({ type: 'edit', field: name, value }),
            handleDiscard: () => {
                if (pending || !policyQuery.data) return
                dispatch({ type: 'discard', view: policyQuery.data })
            },
            handleSave: () => {
                if (!canWrite || !draft.ready || !dirty || !valid || draft.conflict || pending)
                    return
                save.mutate({
                    expectedVersion: draft.baseVersion,
                    settings: draftSettings(draft.values),
                })
            },
        },
        refs: { tabs: { overview: overviewTab, settings: settingsTab } },
    }
}
