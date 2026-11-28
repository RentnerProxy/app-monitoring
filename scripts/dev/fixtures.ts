import { randomUUID } from 'node:crypto'

import openapi from '../../api/openapi.json'
import { isRecord } from '../../src/lib/guards.ts'
import { validateJson } from '../../src/lib/json-schema.ts'
import { availabilityOf } from '../../src/lib/monitoring/availability.ts'
import { MONITORING_DEFAULTS } from '../../src/lib/monitoring/config.ts'
import { sameSettings, type MonitoringSettings } from '../../src/lib/monitoring/settings.ts'
import type { MonitoringState, OutcomeCode } from '../../src/lib/monitoring/types.ts'

/** A proxy host the fixtures know, with the domains the platform lists for it. */
export interface FixtureHost {
    id: string
    hostname: string
    enabled: boolean
    domains: string[]
}

interface FixtureSample {
    id: string
    checkedAt: number
    status: MonitoringState
    code: OutcomeCode
    durationMs: number | null
    httpStatus: number | null
}

interface FixtureOutage {
    id: string
    startedAt: number
    detectedAt: number
    recoveryStartedAt: number | null
    recoveredAt: number | null
    failureCode: OutcomeCode
    recoveryCode: OutcomeCode | null
    closedReason: 'recovered' | 'policy_changed' | 'monitoring_disabled' | null
    closedAt: number | null
}

/** The latest check of a policy, kept apart from its history like the app's policy row. */
interface FixtureCheckState {
    lastCheckedAt: number | null
    lastOutcome: MonitoringState | null
    lastCode: OutcomeCode | null
    lastDurationMs: number | null
    lastHttpStatus: number | null
    nextCheckAt: number | null
}

interface FixturePolicy {
    id: string
    version: string
    settings: MonitoringSettings
    state: MonitoringState
    current: FixtureCheckState
    samples: FixtureSample[]
    outages: FixtureOutage[]
}

/** A policy with no check yet, due now: what a new or changed policy starts with. */
function uncheckedState(now: number): FixtureCheckState {
    return {
        lastCheckedAt: null,
        lastOutcome: null,
        lastCode: null,
        lastDurationMs: null,
        lastHttpStatus: null,
        nextCheckAt: now,
    }
}

/** A failed operation, answered like the app answers it: a status and a problem code. */
export class FixtureError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        title: string,
    ) {
        super(title)
    }
}

/** The hosts of local development: healthy, down, switched off, imported and wildcard only. */
export const fixtureHosts: FixtureHost[] = [
    {
        id: 'host-app',
        hostname: 'app.example.net',
        enabled: true,
        domains: ['app.example.net', 'www.example.net', '*.example.net'],
    },
    { id: 'host-down', hostname: 'down.example.net', enabled: true, domains: ['down.example.net'] },
    { id: 'host-off', hostname: 'off.example.net', enabled: false, domains: ['off.example.net'] },
    {
        id: 'host-legacy',
        hostname: 'legacy.example.net',
        enabled: true,
        domains: ['legacy.example.net'],
    },
    {
        id: 'host-wild',
        hostname: 'wild.example.net',
        enabled: true,
        domains: ['*.wild.example.net'],
    },
]

const minute = 60_000
/** The app reports UTC times with microseconds; the fixtures do too. */
const iso = (time: number | null) =>
    time === null ? null : new Date(time).toISOString().replace('Z', '000Z')

function sample(
    checkedAt: number,
    status: MonitoringState,
    code: OutcomeCode,
    durationMs: number | null,
    httpStatus: number | null,
): FixtureSample {
    return { id: randomUUID(), checkedAt, status, code, durationMs, httpStatus }
}

/** 260 checks a minute apart: mostly healthy, a five-check timeout outage, some unknown checks. */
function appHistory(now: number) {
    const samples: FixtureSample[] = []
    for (let index = 0; index < 260; index += 1) {
        const checkedAt = now - 30_000 - index * minute
        if (index >= 100 && index < 105) {
            samples.push(sample(checkedAt, 'unhealthy', 'upstream_timeout', 3_000, null))
        } else if (index % 37 === 5) {
            samples.push(sample(checkedAt, 'unknown', 'runtime_unavailable', null, null))
        } else if (index === 61) {
            samples.push(sample(checkedAt, 'unhealthy', 'unexpected_status', 41, 503))
        } else {
            samples.push(
                sample(
                    checkedAt,
                    'healthy',
                    'expected_status',
                    20 + ((index * 17) % 90),
                    index % 9 ? 200 : 301,
                ),
            )
        }
    }
    const outage: FixtureOutage = {
        id: randomUUID(),
        startedAt: now - 30_000 - 104 * minute,
        detectedAt: now - 30_000 - 102 * minute,
        recoveryStartedAt: now - 30_000 - 99 * minute,
        recoveredAt: now - 30_000 - 98 * minute,
        failureCode: 'upstream_timeout',
        recoveryCode: 'expected_status',
        closedReason: 'recovered',
        closedAt: now - 30_000 - 98 * minute,
    }
    return { samples, outages: [outage] }
}

function downHistory(now: number) {
    const samples = Array.from({ length: 30 }, (_, index) =>
        sample(now - 20_000 - index * minute, 'unhealthy', 'upstream_unreachable', 7, null),
    )
    const outage: FixtureOutage = {
        id: randomUUID(),
        startedAt: now - 20_000 - 29 * minute,
        detectedAt: now - 20_000 - 27 * minute,
        recoveryStartedAt: null,
        recoveredAt: null,
        failureCode: 'upstream_unreachable',
        recoveryCode: null,
        closedReason: null,
        closedAt: null,
    }
    return { samples, outages: [outage] }
}

function policy(
    settings: MonitoringSettings,
    state: MonitoringState,
    history: ReturnType<typeof appHistory>,
): FixturePolicy {
    const [last] = history.samples
    const current: FixtureCheckState = last
        ? {
              lastCheckedAt: last.checkedAt,
              lastOutcome: last.status,
              lastCode: last.code,
              lastDurationMs: last.durationMs,
              lastHttpStatus: last.httpStatus,
              nextCheckAt: last.checkedAt + settings.intervalSeconds * 1_000,
          }
        : uncheckedState(Date.now())
    return { id: randomUUID(), version: randomUUID(), settings, state, current, ...history }
}

/**
 * Change the settings of a stored policy like `savePolicy` of the app: the open outage closes as
 * `policy_changed`, or `monitoring_disabled` when the policy is off, and the state starts over
 * with no check and the next one due now. The history stays.
 */
function changePolicy(entry: FixturePolicy, settings: MonitoringSettings, now: number) {
    for (const outage of entry.outages) {
        if (outage.closedReason !== null) continue
        outage.closedReason = settings.enabled ? 'policy_changed' : 'monitoring_disabled'
        outage.closedAt = now
        outage.recoveryStartedAt = null
    }
    entry.settings = settings
    entry.version = randomUUID()
    entry.state = 'unknown'
    entry.current = uncheckedState(now)
}

function requestSchema(operationId: string) {
    const path = (openapi.paths as Record<string, { post?: unknown }>)[`/app/v1/api/${operationId}`]
    const post = isRecord(path?.post) ? path.post : undefined
    const body = isRecord(post?.requestBody) ? post.requestBody : undefined
    const content = isRecord(body?.content) ? body.content : undefined
    const json = isRecord(content?.['application/json']) ? content['application/json'] : undefined
    return isRecord(json?.schema) ? json.schema : undefined
}

/**
 * The four UI operations of the app over in-memory data, for local development and browser tests
 * without the Linux runtime or a database. They check each request against `api/openapi.json`
 * and answer like the app: the same shapes, cursors, filters and errors.
 */
export function createFixtureOperations(hosts: readonly FixtureHost[] = fixtureHosts) {
    const started = Date.now()
    const policies = new Map<string, FixturePolicy>([
        [
            'host-app',
            policy(
                { ...MONITORING_DEFAULTS, domain: 'app.example.net', enabled: true },
                'healthy',
                appHistory(started),
            ),
        ],
        [
            'host-down',
            policy(
                { ...MONITORING_DEFAULTS, domain: 'down.example.net', enabled: true },
                'unhealthy',
                downHistory(started),
            ),
        ],
        [
            // Imported from built-in monitoring with a timeout above the app's probe deadline.
            'host-legacy',
            policy(
                {
                    ...MONITORING_DEFAULTS,
                    domain: 'legacy.example.net',
                    enabled: true,
                    timeoutMs: 10_000,
                },
                'healthy',
                {
                    samples: Array.from({ length: 12 }, (_, index) =>
                        sample(
                            started - 40_000 - index * minute,
                            'healthy',
                            'expected_status',
                            150 + index,
                            200,
                        ),
                    ),
                    outages: [],
                },
            ),
        ],
    ])

    function host(hostId: unknown) {
        const found = hosts.find((entry) => entry.id === hostId)
        if (!found) throw new FixtureError(404, 'hostNotFound', 'The proxy host is not known')
        return found
    }

    function policyView(entry: FixturePolicy, owner: FixtureHost) {
        const { current } = entry
        const now = new Date()
        const checked =
            entry.settings.enabled && owner.enabled && owner.domains.includes(entry.settings.domain)
        return {
            id: entry.id,
            version: entry.version,
            settings: entry.settings,
            state: entry.state,
            availability: availabilityOf(
                {
                    enabled: entry.settings.enabled,
                    intervalSeconds: entry.settings.intervalSeconds,
                    timeoutMs: entry.settings.timeoutMs,
                    state: entry.state,
                    lastCheckedAt:
                        current.lastCheckedAt === null ? null : new Date(current.lastCheckedAt),
                    lastOutcome: current.lastOutcome,
                    host: { enabled: owner.enabled, domains: owner.domains },
                    domain: entry.settings.domain,
                },
                now,
            ),
            lastCheckedAt: iso(current.lastCheckedAt),
            lastOutcome: current.lastOutcome,
            lastCode: current.lastCode,
            lastDurationMs: current.lastDurationMs,
            lastHttpStatus: current.lastHttpStatus,
            nextCheckAt: checked ? iso(current.nextCheckAt) : null,
        }
    }

    function hostPolicy(owner: FixtureHost) {
        const entry = policies.get(owner.id)
        return {
            hostId: owner.id,
            hostname: owner.hostname,
            domains: owner.domains,
            policy: entry ? policyView(entry, owner) : null,
            defaults: MONITORING_DEFAULTS,
        }
    }

    const handlers: Record<string, (input: Record<string, unknown>) => unknown> = {
        'get-overview'(input) {
            const limit = typeof input.limit === 'number' ? input.limit : 50
            const start = typeof input.cursor === 'string' ? Number(input.cursor.slice(1)) : 0
            if (!Number.isSafeInteger(start) || start < 0) {
                throw new FixtureError(400, 'invalidCursor', 'The cursor is not valid')
            }
            const page = hosts.slice(start, start + limit)
            return {
                hosts: page.map((owner) => {
                    const view = hostPolicy(owner).policy
                    return {
                        hostId: owner.id,
                        hostname: owner.hostname,
                        hostEnabled: owner.enabled,
                        domain: view?.settings.domain ?? null,
                        monitored: view?.settings.enabled === true,
                        availability: view?.availability ?? 'disabled',
                        lastCheckedAt: view?.lastCheckedAt ?? null,
                        lastCode: view?.lastCode ?? null,
                        lastDurationMs: view?.lastDurationMs ?? null,
                        lastHttpStatus: view?.lastHttpStatus ?? null,
                        nextCheckAt: view?.nextCheckAt ?? null,
                    }
                }),
                nextCursor: start + limit < hosts.length ? `c${start + limit}` : null,
            }
        },
        'get-host-policy'(input) {
            return hostPolicy(host(input.hostId))
        },
        'save-host-policy'(input) {
            const owner = host(input.hostId)
            const settings = {
                ...MONITORING_DEFAULTS,
                ...(input.settings as object),
            } as MonitoringSettings
            if (!owner.domains.includes(settings.domain)) {
                throw new FixtureError(
                    400,
                    'invalidRequest',
                    'The domain does not belong to the host',
                )
            }
            const existing = policies.get(owner.id)
            if (existing && sameSettings(existing.settings, settings)) return hostPolicy(owner)
            if ((existing?.version ?? null) !== input.expectedVersion) {
                throw new FixtureError(409, 'conflict', 'The policy changed since it was read')
            }
            if (existing) {
                changePolicy(existing, settings, Date.now())
            } else {
                policies.set(owner.id, {
                    id: randomUUID(),
                    version: randomUUID(),
                    settings,
                    state: 'unknown',
                    current: uncheckedState(Date.now()),
                    samples: [],
                    outages: [],
                })
            }
            return hostPolicy(owner)
        },
        'get-host-history'(input) {
            const entry = policies.get(host(input.hostId).id)
            if (!entry) return { samples: [], outages: [], nextCursor: null }
            const status = typeof input.status === 'string' ? input.status : 'all'
            const since = typeof input.since === 'string' ? Date.parse(input.since) : undefined
            const before = isRecord(input.before)
                ? {
                      checkedAt: Date.parse(String(input.before.checkedAt)),
                      id: String(input.before.id),
                  }
                : undefined
            const limit = typeof input.limit === 'number' ? input.limit : 50
            const matching = entry.samples
                .filter(
                    (check) =>
                        (status === 'all' || check.status === status) &&
                        (since === undefined || check.checkedAt >= since) &&
                        (before === undefined ||
                            check.checkedAt < before.checkedAt ||
                            (check.checkedAt === before.checkedAt && check.id < before.id)),
                )
                .toSorted(
                    (left, right) =>
                        right.checkedAt - left.checkedAt || (left.id < right.id ? 1 : -1),
                )
            const page = matching.slice(0, limit)
            const last = page.at(-1)
            return {
                samples: page.map((check) => ({ ...check, checkedAt: iso(check.checkedAt) })),
                outages: entry.outages
                    .filter(
                        (outage) =>
                            since === undefined ||
                            outage.closedAt === null ||
                            outage.closedAt >= since,
                    )
                    .slice(0, limit)
                    .map((outage) => ({
                        ...outage,
                        startedAt: iso(outage.startedAt),
                        detectedAt: iso(outage.detectedAt),
                        recoveryStartedAt: iso(outage.recoveryStartedAt),
                        recoveredAt: iso(outage.recoveredAt),
                        closedAt: iso(outage.closedAt),
                    })),
                nextCursor:
                    matching.length > limit && last
                        ? { checkedAt: iso(last.checkedAt), id: last.id }
                        : null,
            }
        },
    }

    return {
        /** Run one operation; a failure throws a `FixtureError` with the app's status and code. */
        call(operationId: string, payload: unknown) {
            const handler = handlers[operationId]
            const schema = requestSchema(operationId)
            if (!handler || !schema) throw new FixtureError(404, 'notFound', 'Operation not found')
            if (validateJson(schema, payload, openapi) || !isRecord(payload)) {
                throw new FixtureError(400, 'invalidRequest', 'Invalid request')
            }
            return handler(payload)
        },
        /** Change a host's policy as another user would, so an open draft runs into a conflict. */
        touchPolicy(hostId: string) {
            const entry = policies.get(hostId)
            if (!entry) return false
            changePolicy(
                entry,
                {
                    ...entry.settings,
                    intervalSeconds: entry.settings.intervalSeconds === 90 ? 120 : 90,
                },
                Date.now(),
            )
            return true
        },
    }
}
