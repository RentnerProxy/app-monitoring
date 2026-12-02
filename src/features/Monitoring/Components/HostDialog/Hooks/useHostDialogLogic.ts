import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useMemo, useState } from 'react'

import { MONITORING_UI } from '@/config/monitoring-ui.config.ts'
import { hasProblemStatus } from '@/lib/bridge/problem.ts'
import {
    deniedSession,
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
    validateDraft,
} from '@/lib/monitoring/policy-form.ts'
import { readHostPolicy } from '@/lib/monitoring/responses.ts'
import {
    legacyDomainOptionLength,
    settingsDomainOptions,
    settingsFormDraft,
    settingsFormSnapshot,
    type SettingsFormSnapshot,
    type SettingsFormValues,
} from '@/lib/monitoring/settings-form.ts'
import type { MonitoringSettings } from '@/lib/monitoring/settings.ts'
import type { DraftError } from '@/lib/monitoring/Types/policy-form.types.ts'
import type { HistoryPeriod, HistoryStatus } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type {
    HostDialogLogicResult,
    HostDialogProps,
    HostDialogTab,
} from '../Types/host-dialog.types.ts'
import { useHostHistory } from './useHostHistory.ts'

const statuses: readonly string[] = [
    'all',
    'healthy',
    'unhealthy',
    'unknown',
] satisfies HistoryStatus[]
const periods: readonly string[] = ['recent', 'hour', 'day', 'week'] satisfies HistoryPeriod[]
const domainPreviewLimit = 5
const numericFields = numericSettings.map((name) => {
    const [min, max] = savableRange(name)
    return { name, min, max }
})

function isStatus(value: string | null): value is HistoryStatus {
    return value !== null && statuses.includes(value)
}

function isPeriod(value: string | null): value is HistoryPeriod {
    return value !== null && periods.includes(value)
}

/**
 * One host's monitoring in the platform dialog: the current state, the Overview tab with its
 * history and the Settings tab, whose draft the platform holds. Everything refreshes every 15 s
 * until the platform denies a read.
 */
export function useHostDialogLogic({ hostId }: HostDialogProps): HostDialogLogicResult {
    const { session, ready, call, toast, t, canRead, canWrite, denyWrite } = useMonitoringContext()
    const queryClient = useQueryClient()
    const [tab, setTab] = useState<HostDialogTab>('overview')
    const policyKey = useMemo(() => ['policy', session, hostId] as const, [session, hostId])
    // The session in which the platform denied a read of the policy or the history. It stops both
    // queries and their polling; a new session reads again.
    const [deniedIn, setDeniedIn] = useState<string>()
    const latched = deniedIn !== undefined && deniedIn === session
    // Without monitoring-read in the user's keys, the dialog reads nothing at all.
    const reading = ready && session !== undefined && canRead && !latched

    const policyQuery = useQuery({
        queryKey: policyKey,
        queryFn: async () => readHostPolicy(await call('get-host-policy', { hostId })),
        enabled: reading,
        refetchInterval: latched ? false : MONITORING_UI.pollIntervalMs,
        retry: (count, error) =>
            !isAccessDenied(error) && !hasProblemStatus(error, 404) && count < 3,
    })
    const history = useHostHistory({ hostId, enabled: reading, latched })
    // Latch while rendering, so the denial and the stopped queries arrive in the same commit.
    const nextDenied = deniedSession(deniedIn, session, [policyQuery.error, history.query.error])
    if (nextDenied !== deniedIn) setDeniedIn(nextDenied)
    const denied = !canRead || (nextDenied !== undefined && nextDenied === session)
    const view = denied ? undefined : policyQuery.data

    // The platform holds the draft. While it is dirty, the form keeps the values it started from,
    // so a newer policy shows as a conflict instead of replacing what the user typed.
    const latest = useMemo(() => (view ? settingsFormSnapshot(view) : undefined), [view])
    const [pinned, setPinned] = useState<SettingsFormSnapshot>()
    const [draft, setDraft] = useState<SettingsFormValues>()
    // Unsaved edits belong to the session they were made in; a new session starts over.
    const [editedIn, setEditedIn] = useState(session)
    if (editedIn !== session) {
        setEditedIn(session)
        setPinned(undefined)
        setDraft(undefined)
    }
    const shown = pinned ?? latest
    const conflict =
        pinned !== undefined && latest !== undefined && pinned.version !== latest.version

    const announce = (feedback: Feedback) =>
        toast({
            tone: feedback.severity,
            heading: t(feedback.title),
            text: t(feedback.content),
        })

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
                const newest = await policyQuery.refetch()
                if (newest.isError) throw error
                const version = newest.data?.policy?.version ?? null
                throw new SaveRejectedError(
                    version === input.expectedVersion ? 'refused' : 'conflict',
                    { cause: error },
                )
            }
        },
        onSuccess: async (saved) => {
            // The saved version replaces the draft in the platform's form.
            setPinned(undefined)
            setDraft(undefined)
            queryClient.setQueryData(policyKey, saved)
            toast({
                tone: 'success',
                heading: t('toast.titles.success'),
                text: t('hostMonitoring.saved'),
            })
            await queryClient.invalidateQueries({ queryKey: ['history', session, hostId] })
        },
        onError: (error) => {
            // The form shows the conflict itself once the newer policy arrives.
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

    // A write permission taken away while the user edited discards the draft, and says so.
    const [revocations, setRevocations] = useState(0)
    if (!canWrite && pinned !== undefined) {
        setPinned(undefined)
        setDraft(undefined)
        setRevocations((count) => count + 1)
    }
    const announceRevoked = useEffectEvent(() =>
        toast({
            tone: 'warning',
            heading: t('toast.titles.warning'),
            text: t('monitoring.writeRevoked'),
        }),
    )
    useEffect(() => {
        if (revocations > 0) announceRevoked()
    }, [revocations])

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
    const domains = view?.domains ?? []
    const preview = domains.slice(0, domainPreviewLimit).filter((domain) =>
        // A DNS name can reach 253 characters, plus the wildcard prefix.
        /^[^\p{Cc}\p{Cs}]{1,255}$/u.test(domain),
    )
    const remaining = domains.length - preview.length
    const domainDescription = [
        ...preview,
        ...(remaining > 0 ? [t('hostMonitoring.moreDomains', { count: remaining })] : []),
    ].join(', ')
    const eligible = eligibleDomains(domains)
    const values = draft ?? shown?.values
    const savedDomain = shown?.values.domain
    // A text field can carry a full hostname even when the host still limits select options.
    const useDomainTextField =
        (typeof savedDomain === 'string' && savedDomain.length > legacyDomainOptionLength) ||
        (eligible.length > 0 &&
            eligible.every((domain) => domain.length > legacyDomainOptionLength))
    const errors = values ? validateDraft(settingsFormDraft(values), domains) : {}

    return {
        state: {
            domainDescription,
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
                samples: history.samples,
                outages: history.outages,
                status: history.status,
                period: history.period,
                more: Boolean(history.query.hasNextPage),
                loadingMore: history.query.isFetchingNextPage,
                capped: history.capped,
            },
            form: {
                values: shown?.values ?? {},
                version: shown?.version ?? 'new',
                errors: Object.fromEntries(
                    Object.entries(errors).map(([field, error]) => [field, errorMessage(error)]),
                ),
                domainOptions: useDomainTextField
                    ? []
                    : settingsDomainOptions(eligible, savedDomain, values?.domain),
                useDomainTextField,
                eligibleDomains: eligible,
                numericFields,
                conflict,
                pending: save.isPending,
            },
        },
        handler: {
            handleTab: (next) => {
                if (next === 'overview' || next === 'settings') setTab(next)
            },
            handleConfigure: () => setTab('settings'),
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
            handleFormChange: ({ values: next, dirty }) => {
                if (!dirty) {
                    // Discarded or saved: the form follows the newest policy again.
                    setPinned(undefined)
                    setDraft(undefined)
                    return
                }
                if (!pinned && shown) setPinned(shown)
                setDraft(next)
            },
            handleSubmit: ({ values: submitted }) => {
                if (!canWrite || !shown || conflict || save.isPending) return
                if (Object.keys(validateDraft(settingsFormDraft(submitted), domains)).length > 0) {
                    // A refused submit still needs an answer: a new values object of the same
                    // version is a form update, which ends the platform's wait and keeps the draft.
                    setDraft(submitted)
                    setPinned({ ...shown, values: { ...shown.values } })
                    return
                }
                save.mutate({
                    expectedVersion: shown.expectedVersion,
                    settings: draftSettings(settingsFormDraft(submitted)),
                })
            },
        },
    }
}
