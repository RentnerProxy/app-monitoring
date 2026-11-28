import { expect, test } from 'bun:test'

import openapi from '../../api/openapi.json'
import { validateJson } from '../lib/json-schema.ts'
import { copy } from '../features/Monitoring/copy.ts'
import { readOverviewPage, summarize, type OverviewHost } from '../features/Monitoring/overview.ts'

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

test('Every availability the app reports has a label in both languages', () => {
    const states = (openapi.components.schemas.Overview.properties.hosts.items.properties
        .availability.enum ?? []) as string[]
    for (const language of [copy.en, copy.de]) {
        for (const state of states) {
            expect(Object.keys(language.availability)).toContain(state)
        }
        expect(Object.keys(language.availability).toSorted()).toEqual(states.toSorted())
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
