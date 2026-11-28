import { expect, test } from 'bun:test'

import openapi from '../../api/openapi.json'
import { createFixtureOperations, FixtureError } from '../../scripts/dev/fixtures.ts'
import { validateJson } from '../lib/json-schema.ts'

function responseSchema(operationId: string) {
    const paths = openapi.paths as Record<
        string,
        { post: { responses: { 200: { content: { 'application/json': { schema: object } } } } } }
    >
    const path = paths[`/app/v1/api/${operationId}`]
    if (!path) throw new Error('Unknown operation ' + operationId)
    return path.post.responses[200].content['application/json'].schema as Record<string, unknown>
}

function call(operations: ReturnType<typeof createFixtureOperations>, id: string, input: object) {
    const answer = operations.call(id, input)
    expect(validateJson(responseSchema(id), answer, openapi)).toBeUndefined()
    return answer as Record<string, any>
}

function failure(run: () => unknown) {
    try {
        run()
    } catch (error) {
        if (error instanceof FixtureError) return { status: error.status, code: error.code }
        throw error
    }
    throw new Error('The operation did not fail')
}

test('The fixture overview pages through every host like the app', () => {
    const operations = createFixtureOperations()
    const first = call(operations, 'get-overview', { limit: 2 })
    expect(first.hosts.map((host: { hostId: string }) => host.hostId)).toEqual([
        'host-app',
        'host-down',
    ])
    const rest = call(operations, 'get-overview', { limit: 100, cursor: first.nextCursor })
    expect(rest.nextCursor).toBeNull()
    expect(rest.hosts.map((host: { availability: string }) => host.availability)).toEqual([
        'disabled',
        'healthy',
        'disabled',
    ])
})

test('The fixture policies cover a stored policy, none, and an imported 10,000 ms timeout', () => {
    const operations = createFixtureOperations()
    expect(call(operations, 'get-host-policy', { hostId: 'host-app' }).policy.availability).toBe(
        'healthy',
    )
    expect(call(operations, 'get-host-policy', { hostId: 'host-off' }).policy).toBeNull()
    expect(
        call(operations, 'get-host-policy', { hostId: 'host-legacy' }).policy.settings.timeoutMs,
    ).toBe(10_000)
    expect(failure(() => operations.call('get-host-policy', { hostId: 'host-gone' }))).toEqual({
        status: 404,
        code: 'hostNotFound',
    })
    expect(failure(() => operations.call('get-host-policy', { hostId: 'Bad' }))).toEqual({
        status: 400,
        code: 'invalidRequest',
    })
})

test('The fixture history pages by cursor and filters by status and time', () => {
    const operations = createFixtureOperations()
    const first = call(operations, 'get-host-history', { hostId: 'host-app', limit: 100 })
    expect(first.samples).toHaveLength(100)
    expect(first.outages).toHaveLength(1)
    const second = call(operations, 'get-host-history', {
        hostId: 'host-app',
        limit: 100,
        before: first.nextCursor,
    })
    expect(second.samples[0].checkedAt < first.samples[99].checkedAt).toBe(true)
    const third = call(operations, 'get-host-history', {
        hostId: 'host-app',
        limit: 100,
        before: second.nextCursor,
    })
    expect(third.samples).toHaveLength(60)
    expect(third.nextCursor).toBeNull()
    const unhealthy = call(operations, 'get-host-history', {
        hostId: 'host-app',
        status: 'unhealthy',
        limit: 100,
    })
    expect(
        unhealthy.samples.every((sample: { status: string }) => sample.status === 'unhealthy'),
    ).toBe(true)
    const hour = call(operations, 'get-host-history', {
        hostId: 'host-app',
        since: new Date(Date.now() - 3_600_000).toISOString(),
        limit: 100,
    })
    expect(hour.samples.length).toBeGreaterThan(55)
    expect(hour.samples.length).toBeLessThan(62)
    // The outage of the app host closed before the last hour.
    expect(hour.outages).toEqual([])
})

test('A fixture save uses optimistic concurrency, and another user can change the policy', () => {
    const operations = createFixtureOperations()
    const before = call(operations, 'get-host-policy', { hostId: 'host-app' })
    const settings = { ...before.policy.settings, intervalSeconds: 90 }
    expect(
        failure(() =>
            operations.call('save-host-policy', {
                hostId: 'host-app',
                expectedVersion: null,
                settings,
            }),
        ),
    ).toEqual({ status: 409, code: 'conflict' })
    const saved = call(operations, 'save-host-policy', {
        hostId: 'host-app',
        expectedVersion: before.policy.version,
        settings,
    })
    expect(saved.policy.settings.intervalSeconds).toBe(90)
    expect(saved.policy.version).not.toBe(before.policy.version)
    // Like the app, a save above the probe deadline is an invalid request.
    expect(
        failure(() =>
            operations.call('save-host-policy', {
                hostId: 'host-legacy',
                expectedVersion: null,
                settings: { domain: 'legacy.example.net', timeoutMs: 10_000 },
            }),
        ),
    ).toEqual({ status: 400, code: 'invalidRequest' })
    expect(operations.touchPolicy('host-app')).toBe(true)
    expect(call(operations, 'get-host-policy', { hostId: 'host-app' }).policy.version).not.toBe(
        saved.policy.version,
    )
    expect(operations.touchPolicy('host-off')).toBe(false)
})

test('A changed fixture save starts the check state over, an unchanged one changes nothing', () => {
    const operations = createFixtureOperations()
    const before = call(operations, 'get-host-policy', { hostId: 'host-app' }).policy
    const unchanged = call(operations, 'save-host-policy', {
        hostId: 'host-app',
        expectedVersion: null,
        settings: before.settings,
    }).policy
    expect(unchanged).toEqual(before)

    const changed = call(operations, 'save-host-policy', {
        hostId: 'host-app',
        expectedVersion: before.version,
        settings: { ...before.settings, domain: 'www.example.net' },
    }).policy
    // Like the app: unknown, never checked on the new domain, and due now.
    expect(changed).toMatchObject({
        state: 'unknown',
        availability: 'not_checked',
        lastCheckedAt: null,
        lastOutcome: null,
        lastCode: null,
        lastDurationMs: null,
        lastHttpStatus: null,
    })
    expect(Date.parse(changed.nextCheckAt)).toBeLessThanOrEqual(Date.now())
    // The history of the old settings stays.
    const history = call(operations, 'get-host-history', { hostId: 'host-app', limit: 100 })
    expect(history.samples).toHaveLength(100)
})

test('A changed fixture save closes the open outage like the app', () => {
    const disabling = createFixtureOperations()
    const down = call(disabling, 'get-host-policy', { hostId: 'host-down' }).policy
    const open = call(disabling, 'get-host-history', { hostId: 'host-down' }).outages[0]
    expect(open.closedReason).toBeNull()
    call(disabling, 'save-host-policy', {
        hostId: 'host-down',
        expectedVersion: down.version,
        settings: { ...down.settings, enabled: false },
    })
    const closed = call(disabling, 'get-host-history', { hostId: 'host-down' }).outages[0]
    expect(closed).toMatchObject({ id: open.id, closedReason: 'monitoring_disabled' })
    expect(closed.closedAt).not.toBeNull()
    expect(closed.recoveryStartedAt).toBeNull()

    // Another user changing an enabled policy closes it as changed.
    const changing = createFixtureOperations()
    expect(changing.touchPolicy('host-down')).toBe(true)
    expect(call(changing, 'get-host-history', { hostId: 'host-down' }).outages[0]).toMatchObject({
        closedReason: 'policy_changed',
    })
    expect(call(changing, 'get-host-policy', { hostId: 'host-down' }).policy.state).toBe('unknown')
})
