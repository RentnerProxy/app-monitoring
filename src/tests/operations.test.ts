import { expect, test } from 'bun:test'
import { hostTableCellsResult } from '@rentnerproxy/app-contracts/schemas'

import openapi from '../../api/openapi.json'
import { validateJson } from '../lib/json-schema.ts'
import { MONITORING_DEFAULTS } from '../lib/monitoring/config.ts'
import { createCursorCodec } from '../server/monitoring/cursor.ts'
import type { HostDirectory } from '../server/monitoring/directory.ts'
import { OperationError, runOperation } from '../server/monitoring/operations.ts'
import type {
    History,
    MonitoredRow,
    OverviewEntry,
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

const cellHostId = (index: number) => `0198d98a-0000-7000-8000-00000000000${index}`

interface Calls {
    hosts: string[][]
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
        lastPage?: boolean
        cursors?: ReturnType<typeof createCursorCodec>
        /** The hosts the host table column reads, by ID; one more becomes known after a listing. */
        cached?: OverviewEntry[]
        listed?: OverviewEntry
    } = {},
) {
    const calls: Calls = {
        hosts: [],
        saved: [],
        history: [],
        overview: [],
        audited: [],
        found: [],
    }
    let cached = options.cached ?? []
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
                nextCursor: options.lastPage ? null : 'host-2',
            }
        },
        readHosts: async (hostIds) => {
            calls.hosts.push([...hostIds])
            return cached.filter((entry) => hostIds.includes(entry.hostId))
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
            if (options.listed?.hostId === hostId) cached = [...cached, options.listed]
            return options.known === false ? null : { ...host, hostId }
        },
    }
    const cursors = options.cursors ?? createCursorCodec()
    const run = (id: string, input: unknown) =>
        runOperation(id, input, {
            store,
            directory,
            cursors,
            now: () => now,
            signal: new AbortController().signal,
            audit: async (hostId, saved) => {
                calls.audited.push([hostId, saved])
                if (options.auditFails) throw new Error('audit unavailable')
            },
        })
    return { run, calls, cursors }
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
    ['get-overview', 'a cursor with a space', { cursor: 'HOST 1' }],
    ['get-overview', 'an empty cursor', { cursor: '' }],
    ['get-overview', 'a cursor of 201 characters', { cursor: 'a'.repeat(201) }],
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

test('The overview answers with the list and a cursor and nothing else', async () => {
    const { run } = harness()
    const overview = (await run('get-overview', { limit: 2 })) as Record<string, unknown>
    // The platform fails closed on any other key, and a count would leak hidden hosts.
    expect(Object.keys(overview).toSorted()).toEqual(['hosts', 'nextCursor'])
    expect(typeof overview.nextCursor).toBe('string')
    expect(overview.nextCursor).not.toBe('host-2')
})

test('The page cursor does not contain or reveal a host ID, and differs on every call', async () => {
    const { run } = harness()
    const cursors = new Set<string>()
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const { nextCursor } = (await run('get-overview', { limit: 2 })) as { nextCursor: string }
        cursors.add(nextCursor)
        expect(nextCursor).toMatch(/^[A-Za-z0-9_-]{40,200}$/u)
        expect(nextCursor).not.toContain('host')
        expect(Buffer.from(nextCursor, 'base64url').toString('latin1')).not.toContain('host-2')
    }
    expect(cursors.size).toBe(5)
})

test('The cursor of one page opens the next, across several pages', async () => {
    const { run, calls } = harness()
    const first = (await run('get-overview', { limit: 2 })) as { nextCursor: string }
    await run('get-overview', { limit: 2, cursor: first.nextCursor })
    const second = (await run('get-overview', { limit: 3, cursor: first.nextCursor })) as {
        nextCursor: string
    }
    await run('get-overview', { cursor: second.nextCursor })
    // The store sees the host ID the cursor stands for.
    expect(calls.overview).toEqual([
        [2, undefined],
        [2, 'host-2'],
        [3, 'host-2'],
        [50, 'host-2'],
    ])
})

test('A tampered, foreign, truncated or invented cursor is refused with a clear code', async () => {
    const { run, calls } = harness()
    const { nextCursor } = (await run('get-overview', { limit: 2 })) as { nextCursor: string }
    const flipped = nextCursor.slice(0, -2) + (nextCursor.endsWith('AA') ? 'BB' : 'AA')
    const middle = Math.floor(nextCursor.length / 2)
    const altered =
        nextCursor.slice(0, middle) +
        (nextCursor[middle] === 'A' ? 'B' : 'A') +
        nextCursor.slice(middle + 1)
    const foreign = (await harness().run('get-overview', { limit: 2 })) as { nextCursor: string }
    const plainId = 'host-2'
    for (const cursor of [
        flipped,
        altered,
        nextCursor.slice(0, -4),
        foreign.nextCursor,
        plainId,
        Buffer.from(plainId).toString('base64url'),
        'A'.repeat(60),
        '_'.repeat(5),
    ]) {
        const error = await rejection(run('get-overview', { cursor }))
        expect(error).toMatchObject({ status: 400, code: 'invalidCursor' })
    }
    // Only the first call reached the store.
    expect(calls.overview).toHaveLength(1)
})

test('A cursor from another process is refused, as after a restart', async () => {
    const before = harness()
    const { nextCursor } = (await before.run('get-overview', { limit: 2 })) as {
        nextCursor: string
    }
    const after = harness()
    expect(await rejection(after.run('get-overview', { cursor: nextCursor }))).toMatchObject({
        status: 400,
        code: 'invalidCursor',
    })
})

test('The last page has no cursor', async () => {
    const { run } = harness({ lastPage: true })
    expect(await run('get-overview', {})).toMatchObject({ nextCursor: null })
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

test('The host table column answers one cell per known host: state, last duration and check', async () => {
    const cells = [
        {
            hostId: cellHostId(1),
            hostname: 'app.example.net',
            hostEnabled: true,
            domains: ['app.example.net'],
            policy: policyRow({ hostId: cellHostId(1) }),
        },
        {
            hostId: cellHostId(2),
            hostname: 'plain.example.net',
            hostEnabled: true,
            domains: ['plain.example.net'],
            policy: null,
        },
        {
            hostId: cellHostId(3),
            hostname: 'off.example.net',
            hostEnabled: false,
            domains: ['app.example.net'],
            policy: policyRow({ hostId: cellHostId(3), lastCheckedAt: null, lastDurationMs: null }),
        },
    ]
    const { run, calls } = harness({ cached: cells, known: false })
    const result = await run('get-host-cells', {
        proxyHostIds: [cellHostId(1), cellHostId(2), cellHostId(3), cellHostId(4)],
    })
    expectValidResponse('get-host-cells', result)
    expect(hostTableCellsResult.parse(result)).toEqual({
        cells: [
            {
                proxyHostId: cellHostId(1),
                status: { tone: 'positive', label: { en: 'Healthy', de: 'Erreichbar' } },
                measure: { value: 30, unit: 'ms' },
                time: '2026-06-01T11:59:55.000Z',
            },
            {
                proxyHostId: cellHostId(2),
                status: {
                    tone: 'paused',
                    label: { en: 'Monitoring disabled', de: 'Monitoring deaktiviert' },
                },
            },
            {
                proxyHostId: cellHostId(3),
                status: { tone: 'paused', label: { en: 'Host disabled', de: 'Host deaktiviert' } },
            },
        ],
    })
    // The unknown host was looked up once; it stayed unknown, so the store was read once.
    expect(calls.found).toEqual([cellHostId(4)])
    expect(calls.hosts).toHaveLength(1)
})

test('A host the cache did not know yet gets its cell after one listing', async () => {
    const listed = {
        hostId: cellHostId(5),
        hostname: 'new.example.net',
        hostEnabled: true,
        domains: ['new.example.net'],
        policy: null,
    }
    const { run, calls } = harness({ listed })
    const result = (await run('get-host-cells', { proxyHostIds: [cellHostId(5)] })) as {
        cells: { proxyHostId: string }[]
    }
    expect(result.cells.map(({ proxyHostId }) => proxyHostId)).toEqual([cellHostId(5)])
    expect(calls.hosts).toEqual([[cellHostId(5)], [cellHostId(5)]])
})

test('The host table column takes only platform host IDs, at most 100', async () => {
    const { run } = harness()
    for (const proxyHostIds of [
        [],
        ['host-1'],
        [cellHostId(1).toUpperCase()],
        Array.from({ length: 101 }, (_, index) => cellHostId(index % 10)),
    ]) {
        // oxlint-disable-next-line no-await-in-loop -- Each case checks its own refusal.
        const error = await rejection(run('get-host-cells', { proxyHostIds }))
        expect(error).toBeInstanceOf(OperationError)
        expect((error as OperationError).code).toBe('invalidRequest')
    }
})
