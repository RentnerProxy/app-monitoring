import { toast } from '@rentnerkev/toasts'
import { useEffect, useEffectEvent, useState } from 'react'

import {
    emptyDraft,
    followPolicy,
    isDraftDirty,
    reduceDraft,
    validateDraft,
} from '@/lib/monitoring/policy-form.ts'
import type { DraftEvent } from '@/lib/monitoring/Types/policy-form.types.ts'
import type { HostPolicyView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'

/**
 * The settings draft of one host. It follows the latest policy while it is clean, keeps the edits
 * and their base version while it is dirty, and turns a policy that changed meanwhile into a
 * conflict, announced once. A denied read erases the draft.
 */
export function usePolicyDraft({
    owner,
    view,
    denied,
    writable,
}: {
    owner: string
    view: HostPolicyView | undefined
    denied: boolean
    /** The user's keys allow writing; losing it discards a dirty draft with a warning. */
    writable: boolean
}) {
    const { t } = useMonitoringContext()
    const [stored, setStored] = useState(emptyDraft)
    // Follow the latest policy while rendering: the reducer returns the same draft when nothing changes.
    const draft = followPolicy(stored, { owner, view, denied, writable })
    if (draft !== stored) setStored(draft)

    const dirty = isDraftDirty(draft)
    const errors = validateDraft(draft.values, view?.domains ?? [])
    const valid = Object.keys(errors).length === 0
    const invalidEpisode = draft.ready && dirty && !valid

    const announceConflict = useEffectEvent(() => {
        toast.warning(t('hostMonitoring.conflict'), { title: t('toast.titles.warning') })
    })
    const announceInvalid = useEffectEvent(() => {
        toast.error(t('hostMonitoring.invalid'), { title: t('toast.titles.error') })
    })
    const announceRevoked = useEffectEvent(() => {
        toast.warning(t('monitoring.writeRevoked'), { title: t('toast.titles.warning') })
    })
    useEffect(() => {
        if (draft.conflict) announceConflict()
    }, [draft.conflict])
    useEffect(() => {
        if (draft.revocations > 0) announceRevoked()
    }, [draft.revocations])
    useEffect(() => {
        if (invalidEpisode) announceInvalid()
    }, [invalidEpisode])

    return {
        draft,
        dirty,
        errors,
        valid,
        dispatch: (event: DraftEvent) => setStored((current) => reduceDraft(current, event)),
    }
}
