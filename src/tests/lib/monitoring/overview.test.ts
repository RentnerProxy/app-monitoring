import { expect, test } from 'bun:test'

import openapi from '../../../../api/openapi.json'
import { validateJson } from '../../../lib/json-schema.ts'
import { locales } from '../../../lib/Language/translate.ts'
import {
    readOverviewPage,
    readOverviewPages,
    ReadRevokedError,
    summarize,
} from '../../../lib/monitoring/overview.ts'
import type { OverviewHost } from '../../../lib/monitoring/Types/views.types.ts'

const page = {
    hosts: [
        {
            hostId: 'host-1',
            hostname: 'app.example.net',
            hostEnabled: true,
            domain: 'app.example.net',
            monitored: true,
            availability: 'healthy',
            lastCheckedAt: '2026-06-01T12:00:00.000Z',
            lastCode: 'expected_status',
            lastDurationMs: 12,
            lastHttpStatus: 200,
            nextCheckAt: '2026-06-01T12:01:00.000Z',
        },
        {
            hostId: 'host-2',
            hostname: 'off.example.net',
            hostEnabled: false,
            domain: null,
            monitored: false,
            availability: 'disabled',
            lastCheckedAt: null,
            lastCode: null,
            lastDurationMs: null,
            lastHttpStatus: null,
            nextCheckAt: null,
        },
    ],
    nextCursor: 'opaque-cursor',
}

test('The page reads what the operation answers', () => {
    const response = (openapi.paths as Record<string, any>)['/app/v1/api/get-overview'].post
        .responses['200'].content['application/json'].schema
    expect(validateJson(response, page, openapi)).toBeUndefined()
    expect(readOverviewPage(page)).toEqual({
        hosts: [
            {
                hostId: 'host-1',
                hostname: 'app.example.net',
                monitored: true,
                availability: 'healthy',
                lastCheckedAt: '2026-06-01T12:00:00.000Z',
                lastDurationMs: 12,
                lastHttpStatus: 200,
            },
            {
                hostId: 'host-2',
                hostname: 'off.example.net',
                monitored: false,
                availability: 'disabled',
                lastCheckedAt: null,
                lastDurationMs: null,
                lastHttpStatus: null,
            },
        ],
        nextCursor: 'opaque-cursor',
    })
})

test('Anything else is no page', () => {
    for (const value of [
        null,
        [],
        {},
        { ...page, hosts: [{ ...page.hosts[0], monitored: 'yes' }] },
        { ...page, hosts: [{ ...page.hosts[0], availability: 'great' }] },
        { ...page, hosts: [{ ...page.hosts[0], hostname: 1 }] },
        { ...page, hosts: 'all' },
    ]) {
        expect(readOverviewPage(value)).toBeUndefined()
    }
})

test('Every availability the app reports has a label in every language', () => {
    const states = (openapi.components.schemas.Overview.properties.hosts.items.properties
        .availability.enum ?? []) as string[]
    for (const messages of Object.values(locales)) {
        expect(Object.keys(messages.hostMonitoring.states).toSorted()).toEqual(states.toSorted())
    }
})

function host(availability: OverviewHost['availability'], monitored = true): OverviewHost {
    return {
        hostId: crypto.randomUUID(),
        hostname: 'h.example.net',
        monitored,
        availability,
        lastCheckedAt: null,
        lastDurationMs: null,
        lastHttpStatus: null,
    }
}

test('The summary counts the hosts that were loaded', () => {
    expect(summarize([])).toEqual({
        hosts: 0,
        monitored: 0,
        healthy: 0,
        unhealthy: 0,
        unknown: 0,
        stale: 0,
    })
    expect(
        summarize([
            host('healthy'),
            host('healthy'),
            host('unhealthy'),
            host('stale'),
            host('unknown'),
            host('not_checked'),
            host('host_disabled'),
            host('domain_removed'),
            host('disabled', false),
            host('disabled', false),
        ]),
    ).toEqual({ hosts: 10, monitored: 8, healthy: 2, unhealthy: 1, unknown: 4, stale: 1 })
})

test('A host that is not monitored counts only as a host', () => {
    // Whatever its availability says: only monitored hosts count towards a state.
    expect(summarize([host('healthy', false), host('unhealthy', false)])).toEqual({
        hosts: 2,
        monitored: 0,
        healthy: 0,
        unhealthy: 0,
        unknown: 0,
        stale: 0,
    })
})

function hostPage(hostId: string, nextCursor: string | null) {
    return { hosts: [{ ...page.hosts[0], hostId }], nextCursor }
}

test('Every overview page is read while the user may read', async () => {
    const cursors: unknown[] = []
    const hosts = await readOverviewPages({
        call: async (payload) => {
            cursors.push(payload.cursor)
            return payload.cursor === undefined ? hostPage('a', 'next') : hostPage('b', null)
        },
        canRead: () => true,
        pageLimit: 100,
        maxPages: 12,
    })
    expect(hosts.map((host) => host.hostId)).toEqual(['a', 'b'])
    expect(cursors).toEqual([undefined, 'next'])
})

test('Revoked read access stops the page loop before the next request', async () => {
    let readable = true
    let calls = 0
    const reading = readOverviewPages({
        call: async () => {
            calls += 1
            // The keys change while the first page is on its way.
            readable = false
            return hostPage('a', 'next')
        },
        canRead: () => readable,
        pageLimit: 100,
        maxPages: 12,
    })
    await expect(reading).rejects.toBeInstanceOf(ReadRevokedError)
    expect(calls).toBe(1)
    // Without read access nothing is requested at all.
    calls = 0
    await expect(
        readOverviewPages({
            call: async () => {
                calls += 1
                return hostPage('a', null)
            },
            canRead: () => false,
            pageLimit: 100,
            maxPages: 12,
        }),
    ).rejects.toBeInstanceOf(ReadRevokedError)
    expect(calls).toBe(0)
})
