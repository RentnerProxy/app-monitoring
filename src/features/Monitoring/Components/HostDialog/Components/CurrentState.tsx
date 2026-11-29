import { Badge, DescriptionItem, DescriptionList, Text, Time } from '@rentnerproxy/app-ui/react'

import { availabilityTones } from '@/lib/monitoring/remote-views.ts'
import type { PolicyView } from '@/lib/monitoring/Types/views.types.ts'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'

/** The state of the host right now: availability, last and next check and the last outcome. */
export default function CurrentState({ policy }: { readonly policy: PolicyView | null }) {
    const { t } = useMonitoringContext()
    const availability = policy?.availability ?? 'disabled'
    const outcome = [
        policy?.lastCode ? t(`hostMonitoring.codes.${policy.lastCode}`) : '—',
        ...(policy?.lastHttpStatus === null || policy?.lastHttpStatus === undefined
            ? []
            : [String(policy.lastHttpStatus)]),
        ...(policy?.lastDurationMs === null || policy?.lastDurationMs === undefined
            ? []
            : [`${policy.lastDurationMs} ms`]),
    ].join(' · ')
    return (
        <DescriptionList columns={2}>
            <DescriptionItem label={t('hostMonitoring.status')}>
                <Badge
                    tone={availabilityTones[availability]}
                    label={t(`hostMonitoring.states.${availability}`)}
                    icon="auto"
                />
            </DescriptionItem>
            <DescriptionItem label={t('hostMonitoring.checkedAt')}>
                {policy?.lastCheckedAt ? (
                    <Time value={policy.lastCheckedAt.toISOString()} />
                ) : (
                    <Text tone="muted">{t('monitoring.never')}</Text>
                )}
            </DescriptionItem>
            <DescriptionItem label={t('hostMonitoring.nextCheckAt')}>
                {policy?.nextCheckAt ? <Time value={policy.nextCheckAt.toISOString()} /> : '—'}
            </DescriptionItem>
            <DescriptionItem label={t('hostMonitoring.outcome')}>{outcome}</DescriptionItem>
        </DescriptionList>
    )
}
