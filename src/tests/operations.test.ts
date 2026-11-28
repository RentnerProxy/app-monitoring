import { expect, test } from 'bun:test'

import openapi from '../../api/openapi.json'
import { validateJson } from '../lib/json-schema.ts'
import { MONITORING_DEFAULTS } from '../lib/monitoring/config.ts'
import type { HostDirectory } from '../server/monitoring/directory.ts'
import { OperationError, runOperation } from '../server/monitoring/operations.ts'
import type {
    History,
    MonitoredRow,
    PolicyStore,
    SaveResult,
} from '../server/monitoring/policies.ts'
import type { ListedHost, PolicyRow } from '../server/monitoring/types.ts'

const now = new Date('2026-06-01T12:00:00.000Z')
const version = '018f0000-0000-7000-8000-000000000001'
const host: ListedHost = {
    hostId: 'host-1',
    hostname: 'app.example.net',
    enabled: true,
    domains: ['app.example.net', 'www.example.net', '*.example.net'],
    revision: 'r1',
    probeRevision: 'a'.repeat(64),
}

function policyRow(overrides: Partial<PolicyRow> = {}): PolicyRow {
    return {
        id: '018f0000-0000-7000-8000-0000000000aa',
        hostId: 'host-1',
        version,
        settings: { domain: 'app.example.net', ...MONITORING_DEFAULTS, enabled: true },
        state: 'healthy',
        lastCheckedAt: new Date(now.getTime() - 5_000),
        lastOutcome: 'healthy',
        lastCode: 'expected_status',
        lastDurationMs: 30,
        lastHttpStatus: 200,
        nextCheckAt: new Date(now.getTime() + 55_000),
        ...overrides,
    }
}

interface Calls {
    saved: Parameters<PolicyStore['savePolicy']>[0][]
    history: Parameters<PolicyStore['readHistory']>[0][]
    overview: [number, string | undefined][]
    audited: [string, string][]
    found: string[]
}

function harness(
    options: {
        known?: boolean
        policy?: PolicyRow | null
        save?: SaveResult
        history?: History | null
        monitored?: MonitoredRow[]
        auditFails?: boolean
    } = {},
) {
    const calls: Calls = { saved: [], history: [], overview: [], audited: [], found: [] }
    const policy = options.policy === undefined ? policyRow() : options.policy
    const store: PolicyStore = {
        readPolicy: async () => policy,
        savePolicy: async (input) => {
            calls.saved.push(input)
            return options.save ?? { kind: 'saved', policy: policyRow({ version: 'new' }) }
        },
        readOverview: async (limit, cursor) => {
            calls.overview.push([limit, cursor])
            return {
                entries: [
                    {
                        hostId: 'host-1',
                        hostname: 'app.example.net',
                        hostEnabled: true,
                        domains: ['app.example.net'],
                        policy,
                    },
                    {
                        hostId: 'host-2',
                        hostname: 'other.example.net',
                        hostEnabled: true,
                        domains: ['other.example.net'],
                        policy: null,
                    },
                ],
                nextCursor: 'host-2',
                hostCount: 7,
            }
        },
        readMonitored: async () => options.monitored ?? [],
        readHistory: async (query) => {
            calls.history.push(query)
            return options.history === undefined
                ? {
                      samples: [
                          {
                              id: version,
                              checkedAt: '2026-06-01T11:59:55.000100Z',
                              status: 'healthy',
                              code: 'expected_status',
                              durationMs: 30,
                              httpStatus: 200,
                          },
                      ],
                      outages: [],
                      nextCursor: { checkedAt: '2026-06-01T11:59:55.000100Z', id: version },
                  }
                : options.history
        },
    }
    const directory: Pick<HostDirectory, 'find'> = {
        find: async (hostId) => {
            calls.found.push(hostId)
            return options.known === false ? null : { ...host, hostId }
        },
    }
    const run = (id: string, input: unknown) =>
        runOperation(id, input, {
            store,
            directory,
            now: () => now,
            signal: new AbortController().signal,
            audit: async (hostId, saved) => {
                calls.audited.push([hostId, saved])
                if (options.auditFails) throw new Error('audit unavailable')
            },
        })
    return { run, calls }
}

function responseSchema(id: string) {
    const path = (openapi.paths as Record<string, { post: Record<string, any> }>)[
        `/app/v1/api/${id}`
    ]
    return path?.post.responses['200'].content['application/json'].schema as Record<string, unknown>
}

function expectValidResponse(id: string, value: unknown) {
    expect(validateJson(responseSchema(id), value, openapi)).toBeUndefined()
}

async function rejection(promise: Promise<unknown>) {
    try {
        await promise
    } catch (error) {
        return error
    }
    throw new Error('The operation succeeded')
}

const settings = { domain: 'app.example.net' }
const save = { hostId: 'host-1', expectedVersion: null, settings }

/** Every payload must be refused before a handler or the store sees it. */
const invalid: [string, string, unknown][] = [
    ['get-overview', 'a limit of zero', { limit: 0 }],
    ['get-overview', 'a limit above 100', { limit: 101 }],
    ['get-overview', 'a fractional limit', { limit: 1.5 }],
    ['get-overview', 'a limit as text', { limit: '10' }],
    ['get-overview', 'a cursor that is no host ID', { cursor: 'HOST 1' }],
    ['get-overview', 'an unknown field', { limit: 10, filter: 'all' }],
    ['get-overview', 'an array', []],
    ['get-overview', 'null', null],
    ['get-host-policy', 'no host', {}],
    ['get-host-policy', 'a host ID with capitals', { hostId: 'Host-1' }],
    ['get-host-policy', 'a host ID with a slash', { hostId: 'a/b' }],
    ['get-host-policy', 'a host ID of 65 characters', { hostId: 'a'.repeat(65) }],
    ['get-host-policy', 'an empty host ID', { hostId: '' }],
    ['get-host-policy', 'a numeric host ID', { hostId: 1 }],
    ['get-host-policy', 'an unknown field', { hostId: 'host-1', extra: true }],
    ['get-host-history', 'no host', { limit: 5 }],
    ['get-host-history', 'a limit of zero', { hostId: 'host-1', limit: 0 }],
    ['get-host-history', 'a limit above 100', { hostId: 'host-1', limit: 101 }],
    ['get-host-history', 'an unknown status', { hostId: 'host-1', status: 'stale' }],
    ['get-host-history', 'a since that is no time', { hostId: 'host-1', since: 'yesterday' }],
    [
        'get-host-history',
        'a since in local time',
        { hostId: 'host-1', since: '2026-06-01T10:00:00+02:00' },
    ],
    [
        'get-host-history',
        'a cursor without an ID',
        { hostId: 'host-1', before: { checkedAt: '2026-06-01T10:00:00Z' } },
    ],
    [
        'get-host-history',
        'a cursor with a bad ID',
        { hostId: 'host-1', before: { checkedAt: '2026-06-01T10:00:00Z', id: 'x' } },
    ],
    ['save-host-policy', 'no settings', { hostId: 'host-1', expectedVersion: null }],
    ['save-host-policy', 'no expected version', { hostId: 'host-1', settings }],
    ['save-host-policy', 'no domain', { ...save, settings: {} }],
    ['save-host-policy', 'a wildcard domain', { ...save, settings: { domain: '*.example.net' } }],
    [
        'save-host-policy',
        'a domain with capitals',
        { ...save, settings: { domain: 'App.example.net' } },
    ],
    ['save-host-policy', 'an empty label', { ...save, settings: { domain: 'a..example.net' } }],
    [
        'save-host-policy',
        'a domain with a space',
        { ...save, settings: { domain: 'a b.example.net' } },
    ],
    [
        'save-host-policy',
        'a domain of 254 characters',
        { ...save, settings: { domain: `${'a'.repeat(250)}.net` } },
    ],
    [
        'save-host-policy',
        'an expected version that is no ID',
        { ...save, expectedVersion: 'latest' },
    ],
    [
        'save-host-policy',
        'an expected version in capitals',
        { ...save, expectedVersion: version.toUpperCase() },
    ],
    ['save-host-policy', 'an unknown setting', { ...save, settings: { ...settings, retries: 3 } }],
    ['save-host-policy', 'an unknown field', { ...save, force: true }],
    [
        'save-host-policy',
        'an enabled flag as text',
        { ...save, settings: { ...settings, enabled: 'true' } },
    ],
    ...Object.entries({
        intervalSeconds: [29, 86_401, 60.5, '60'],
        timeoutMs: [999, 8_001, 10_000, 3000.1],
        expectedStatus: [99, 600, 200.5],
        failureThreshold: [0, 21, 1.5],
        recoveryThreshold: [0, 21, 1.5],
        retentionDays: [0, 31, 7.5],
        sampleLimit: [9, 10_001, 100.5],
        incidentLimit: [0, 1_001, 10.5],
    }).flatMap(([name, values]) =>
        values.map((value): [string, string, unknown] => [
            'save-host-policy',
            `${name} of ${JSON.stringify(value)}`,
            { ...save, settings: { ...settings, [name]: value } },
        ]),
    ),
]

test.each(invalid)('%s refuses %s before touching the store', async (id, _label, input) => {
    const { run, calls } = harness()
    const error = await rejection(run(id, input))
    expect(error).toBeInstanceOf(OperationError)
    expect(error).toMatchObject({ status: 400, code: 'invalidRequest' })
    expect(calls.found).toEqual([])
    expect(calls.saved).toEqual([])
    expect(calls.history).toEqual([])
    expect(calls.overview).toEqual([])
})

test('The bounds themselves are accepted', async () => {
    const { run, calls } = harness()
    for (const settings of [
        {
            domain: 'app.example.net',
            enabled: true,
            intervalSeconds: 30,
            timeoutMs: 1_000,
            expectedStatus: 100,
            failureThreshold: 1,
            recoveryThreshold: 1,
            retentionDays: 1,
            sampleLimit: 10,
            incidentLimit: 1,
        },
        {
            domain: 'www.example.net',
            enabled: false,
            intervalSeconds: 86_400,
            timeoutMs: 8_000,
            expectedStatus: 599,
            failureThreshold: 20,
            recoveryThreshold: 20,
            retentionDays: 30,
            sampleLimit: 10_000,
            incidentLimit: 1_000,
        },
    ]) {
        await run('save-host-policy', { hostId: 'host-1', expectedVersion: version, settings })
        expect(calls.saved.at(-1)?.settings).toEqual(settings)
    }
})

test('A missing setting takes the built-in default', async () => {
    const { run, calls } = harness()
    await run('save-host-policy', save)
    expect(calls.saved[0]).toEqual({
        hostId: 'host-1',
        expectedVersion: null,
        settings: { domain: 'app.example.net', ...MONITORING_DEFAULTS },
    })
    expect(calls.saved[0]?.settings).toMatchObject({
        enabled: false,
        intervalSeconds: 60,
        timeoutMs: 3_000,
        expectedStatus: 200,
        failureThreshold: 3,
        recoveryThreshold: 2,
        retentionDays: 7,
        sampleLimit: 1_440,
        incidentLimit: 100,
    })
})

test('A domain that is not one of the host domains is refused', async () => {
    const { run, calls } = harness()
    const error = await rejection(
        run('save-host-policy', { ...save, settings: { domain: 'other.example.net' } }),
    )
    expect(error).toMatchObject({ status: 400, code: 'invalidRequest' })
    expect(calls.saved).toEqual([])
})

test('An unknown host is not found, for every operation on one host', async () => {
    const { run } = harness({ known: false })
    for (const [id, input] of [
        ['get-host-policy', { hostId: 'host-9' }],
        ['get-host-history', { hostId: 'host-9' }],
        ['save-host-policy', { ...save, hostId: 'host-9' }],
    ] as const) {
        expect(await rejection(run(id, input))).toMatchObject({ status: 404, code: 'hostNotFound' })
    }
})

test('The operation answers with the schema of the document', async () => {
    const monitored: MonitoredRow[] = [
        { policy: policyRow(), host: { enabled: true, domains: ['app.example.net'] } },
    ]
    const { run } = harness({ monitored })
    const overview = await run('get-overview', { limit: 2 })
    expectValidResponse('get-overview', overview)
    expect(overview).toMatchObject({
        nextCursor: 'host-2',
        totals: { hosts: 7, monitored: 1, healthy: 1, unhealthy: 0, unknown: 0, stale: 0 },
    })
    expect((overview as { hosts: unknown[] }).hosts).toMatchObject([
        { hostId: 'host-1', monitored: true, availability: 'healthy', domain: 'app.example.net' },
        {
            hostId: 'host-2',
            monitored: false,
            availability: 'disabled',
            domain: null,
            nextCheckAt: null,
        },
    ])
    const policy = await run('get-host-policy', { hostId: 'host-1' })
    expectValidResponse('get-host-policy', policy)
    expect(policy).toMatchObject({
        domains: host.domains,
        policy: { version, availability: 'healthy', state: 'healthy' },
        defaults: MONITORING_DEFAULTS,
    })
    const history = await run('get-host-history', { hostId: 'host-1', limit: 1 })
    expectValidResponse('get-host-history', history)
    const saved = await run('save-host-policy', save)
    expectValidResponse('save-host-policy', saved)
})

test('The overview counts every availability, also stale ones', async () => {
    const fresh = policyRow()
    const stale = policyRow({ lastCheckedAt: new Date(now.getTime() - 200_000) })
    const down = policyRow({ state: 'unhealthy', lastOutcome: 'unhealthy' })
    const unclassified = policyRow({ lastOutcome: 'unknown' })
    const active = { enabled: true, domains: ['app.example.net'] }
    const { run } = harness({
        monitored: [fresh, stale, down, unclassified].map((policy) => ({ policy, host: active })),
    })
    const overview = (await run('get-overview', {})) as { totals: unknown }
    expect(overview.totals).toEqual({
        hosts: 7,
        monitored: 4,
        healthy: 1,
        unhealthy: 1,
        unknown: 1,
        stale: 1,
    })
})

test('A host without a policy has none, and the defaults are offered', async () => {
    const { run } = harness({ policy: null })
    const result = await run('get-host-policy', { hostId: 'host-1' })
    expectValidResponse('get-host-policy', result)
    expect(result).toMatchObject({ policy: null, defaults: MONITORING_DEFAULTS })
})

test('The history passes its filters on, and an unknown policy has an empty history', async () => {
    const { run, calls } = harness({ history: null })
    const since = '2026-06-01T10:00:00.123456Z'
    const before = { checkedAt: '2026-06-01T11:00:00.000001Z', id: version }
    const result = await run('get-host-history', {
        hostId: 'host-1',
        status: 'unhealthy',
        since,
        before,
        limit: 20,
    })
    expect(result).toEqual({ samples: [], outages: [], nextCursor: null })
    expect(calls.history).toEqual([
        { hostId: 'host-1', status: 'unhealthy', since, before, limit: 20 },
    ])
    await run('get-host-history', { hostId: 'host-1' })
    expect(calls.history[1]).toEqual({ hostId: 'host-1', status: 'all', limit: 50 })
})

test('A time that is well-formed but impossible is refused', async () => {
    const { run, calls } = harness()
    const error = await rejection(
        run('get-host-history', { hostId: 'host-1', since: '2026-13-45T25:61:61Z' }),
    )
    expect(error).toMatchObject({ status: 400, code: 'invalidRequest' })
    expect(calls.history).toEqual([])
})

test('A saved policy is audited with its version; an unchanged one is not', async () => {
    const saved = harness()
    await saved.run('save-host-policy', save)
    expect(saved.calls.audited).toEqual([['host-1', 'new']])
    const unchanged = harness({ save: { kind: 'unchanged', policy: policyRow() } })
    await unchanged.run('save-host-policy', save)
    expect(unchanged.calls.audited).toEqual([])
})

test('A failing audit does not fail the change', async () => {
    const { run, calls } = harness({ auditFails: true })
    expectValidResponse('save-host-policy', await run('save-host-policy', save))
    expect(calls.audited).toHaveLength(1)
})

test.each([
    ['conflict', 409, 'conflict'],
    ['limit', 409, 'policyLimit'],
    ['frozen', 409, 'engineFrozen'],
] as const)('A %s result is a problem with status %s', async (kind, status, code) => {
    const { run } = harness({ save: { kind } })
    expect(await rejection(run('save-host-policy', save))).toMatchObject({ status, code })
})

test('An operation the app does not have is not found', async () => {
    const { run } = harness()
    expect(await rejection(run('delete-host', {}))).toMatchObject({ status: 404, code: 'notFound' })
})
