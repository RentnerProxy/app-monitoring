import openapi from '../../../api/openapi.json'
import { validateJson } from '@/lib/json-schema.ts'
import { MONITORING_DEFAULTS } from '@/lib/monitoring/config.ts'
import { withDefaults, type MonitoringSettings } from '@/lib/monitoring/settings.ts'

import type { HostDirectory } from './directory.ts'
import type { PolicyStore } from './policies.ts'
import { availabilityOfPolicy, isChecked, policyView } from './view.ts'

/** A failure the caller can act on, answered as a problem document with this status and code. */
export class OperationError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        title: string,
    ) {
        super(title)
        this.name = 'OperationError'
    }
}

export interface OperationDeps {
    store: PolicyStore
    directory: Pick<HostDirectory, 'find'>
    /** Record that a host policy changed. Failing must not fail the change. */
    audit?: (hostId: string, version: string) => Promise<void>
    /** A policy changed: due checks may have changed too. */
    changed?: () => void
    now?: () => Date
    signal: AbortSignal
}

type Input = Record<string, unknown>
type Handler = (input: Input, deps: OperationDeps) => Promise<unknown>

const iso = (value: Date | null) => (value ? value.toISOString() : null)

function requestSchema(id: string) {
    const path = (openapi.paths as Record<string, unknown>)[`/app/v1/api/${id}`] as
        | { post: { requestBody: { content: { 'application/json': { schema: object } } } } }
        | undefined
    return path?.post.requestBody.content['application/json'].schema
}

async function requireHost(input: Input, deps: OperationDeps) {
    const host = await deps.directory.find(String(input.hostId), deps.signal)
    if (!host) throw new OperationError(404, 'hostNotFound', 'The proxy host is not known')
    return host
}

const handlers: Record<string, Handler> = {
    async 'get-overview'(input, deps) {
        const now = (deps.now ?? (() => new Date()))()
        const limit = typeof input.limit === 'number' ? input.limit : 50
        const cursor = typeof input.cursor === 'string' ? input.cursor : undefined
        const page = await deps.store.readOverview(limit, cursor)
        const monitored = await deps.store.readMonitored(1_000)
        const totals = {
            hosts: page.hostCount,
            monitored: monitored.length,
            healthy: 0,
            unhealthy: 0,
            unknown: 0,
            stale: 0,
        }
        for (const { policy, host } of monitored) {
            const availability = availabilityOfPolicy(policy, host, now)
            if (
                availability === 'healthy' ||
                availability === 'unhealthy' ||
                availability === 'stale'
            ) {
                totals[availability] += 1
            } else {
                totals.unknown += 1
            }
        }
        return {
            hosts: page.entries.map(({ hostId, hostname, hostEnabled, domains, policy }) => {
                const host = { enabled: hostEnabled, domains }
                return {
                    hostId,
                    hostname,
                    hostEnabled,
                    domain: policy?.settings.domain ?? null,
                    monitored: policy?.settings.enabled === true,
                    availability: policy ? availabilityOfPolicy(policy, host, now) : 'disabled',
                    lastCheckedAt: iso(policy?.lastCheckedAt ?? null),
                    lastCode: policy?.lastCode ?? null,
                    lastDurationMs: policy?.lastDurationMs ?? null,
                    lastHttpStatus: policy?.lastHttpStatus ?? null,
                    nextCheckAt: policy && isChecked(policy, host) ? iso(policy.nextCheckAt) : null,
                }
            }),
            nextCursor: page.nextCursor,
            totals,
        }
    },

    async 'get-host-policy'(input, deps) {
        const host = await requireHost(input, deps)
        const policy = await deps.store.readPolicy(host.hostId)
        const now = (deps.now ?? (() => new Date()))()
        return {
            hostId: host.hostId,
            hostname: host.hostname,
            domains: host.domains,
            policy: policy ? policyView(policy, host, now) : null,
            defaults: MONITORING_DEFAULTS,
        }
    },

    async 'save-host-policy'(input, deps) {
        const host = await requireHost(input, deps)
        const settings: MonitoringSettings = withDefaults(
            input.settings as Partial<MonitoringSettings> & { domain: string },
        )
        if (!host.domains.includes(settings.domain)) {
            throw new OperationError(
                400,
                'invalidRequest',
                'The domain does not belong to the host',
            )
        }
        const result = await deps.store.savePolicy({
            hostId: host.hostId,
            expectedVersion: (input.expectedVersion as string | null) ?? null,
            settings,
        })
        switch (result.kind) {
            case 'conflict':
                throw new OperationError(409, 'conflict', 'The policy changed since it was read')
            case 'limit':
                throw new OperationError(
                    409,
                    'policyLimit',
                    'The monitoring policy limit is reached',
                )
            case 'frozen':
                throw new OperationError(409, 'engineFrozen', 'Monitoring is being handed over')
            case 'saved':
                deps.changed?.()
                await deps.audit?.(host.hostId, result.policy.version).catch(() => undefined)
        }
        const now = (deps.now ?? (() => new Date()))()
        return {
            hostId: host.hostId,
            hostname: host.hostname,
            domains: host.domains,
            policy: policyView(result.policy, host, now),
            defaults: MONITORING_DEFAULTS,
        }
    },

    async 'get-host-history'(input, deps) {
        const host = await requireHost(input, deps)
        for (const value of [input.since, (input.before as Input | undefined)?.checkedAt]) {
            if (typeof value === 'string' && Number.isNaN(Date.parse(value))) {
                throw new OperationError(400, 'invalidRequest', 'Invalid time')
            }
        }
        const history = await deps.store.readHistory({
            hostId: host.hostId,
            status:
                (input.status as 'all' | 'unknown' | 'healthy' | 'unhealthy' | undefined) ?? 'all',
            ...(typeof input.since === 'string' && { since: input.since }),
            ...(input.before !== undefined && {
                before: input.before as { checkedAt: string; id: string },
            }),
            limit: typeof input.limit === 'number' ? input.limit : 50,
        })
        return history ?? { samples: [], outages: [], nextCursor: null }
    },
}

export const operationIds = Object.keys(handlers)

/**
 * Run one operation. The input is checked against the request schema of `api/openapi.json`, the
 * same schema the gateway applies, before any handler sees it.
 */
export async function runOperation(id: string, input: unknown, deps: OperationDeps) {
    const handler = handlers[id]
    const schema = requestSchema(id)
    if (!handler || !schema) throw new OperationError(404, 'notFound', 'Operation not found')
    const problem = validateJson(schema as Record<string, unknown>, input, openapi)
    if (problem) throw new OperationError(400, 'invalidRequest', 'Invalid request')
    return handler(input as Input, deps)
}
