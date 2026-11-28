import { parseProtocolDocument } from '@rentnerproxy/app-contracts'

import { toSample } from '@/lib/monitoring/availability.ts'

import type { PolicyStore } from './policies.ts'

/** The provider this app registers for the Proxy Hosts table. */
export const monitoringProvider = {
    id: 'monitoring',
    profile: 'monitoring',
    version: '1.0.0',
} as const

/**
 * Answer one `monitoring` provider request: one sample for each monitored host, at most `limit`,
 * ordered by host ID. The sample names the host by the ID the platform listed it with. The result
 * is checked against the SDK contract before it leaves, so a rule the SDK enforces, such as
 * `healthy` matching `state`, can never be broken by a bug here.
 */
export async function invokeMonitoringProvider(
    store: Pick<PolicyStore, 'readMonitored'>,
    body: unknown,
    now: Date = new Date(),
) {
    const request = parseProtocolDocument('ProviderRequest', body)
    if (request.profile !== 'monitoring') throw new TypeError('Not a monitoring request')
    const rows = await store.readMonitored(request.payload.limit)
    const samples = rows.slice(0, request.payload.limit).map(({ policy, host }) =>
        toSample(
            {
                hostId: policy.hostId,
                enabled: policy.settings.enabled,
                intervalSeconds: policy.settings.intervalSeconds,
                timeoutMs: policy.settings.timeoutMs,
                state: policy.state,
                lastCheckedAt: policy.lastCheckedAt,
                lastOutcome: policy.lastOutcome,
                lastHttpStatus: policy.lastHttpStatus,
                lastDurationMs: policy.lastDurationMs,
                host,
                domain: policy.settings.domain,
            },
            now,
        ),
    )
    return parseProtocolDocument('ProviderResult', {
        profile: 'monitoring',
        payload: { samples },
    })
}
