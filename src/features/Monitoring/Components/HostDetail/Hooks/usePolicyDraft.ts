import { toast } from '@rentnerkev/toasts'
import { useEffect, useEffectEvent, useState } from 'react'

import {
    emptyDraft,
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
}: {
    owner: string
    view: HostPolicyView | undefined
    denied: boolean
}) {
    const { t } = useMonitoringContext()
    const [stored, setStored] = useState(emptyDraft)
    // Follow the latest policy while rendering: the reducer returns the same draft when nothing changes.
    let draft = stored
    if (denied) draft = reduceDraft(draft, { type: 'clear' })
    else if (view) draft = reduceDraft(draft, { type: 'sync', owner, view })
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
    useEffect(() => {
        if (draft.conflict) announceConflict()
    }, [draft.conflict])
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
