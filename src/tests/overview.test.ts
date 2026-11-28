import { expect, test } from 'bun:test'

import openapi from '../../api/openapi.json'
import { validateJson } from '../lib/json-schema.ts'
import { copy } from '../features/Monitoring/copy.ts'
import { readOverviewPage } from '../features/Monitoring/overview.ts'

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
    nextCursor: 'host-2',
    totals: { hosts: 2, monitored: 1, healthy: 1, unhealthy: 0, unknown: 0, stale: 0 },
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
                availability: 'healthy',
                lastCheckedAt: '2026-06-01T12:00:00.000Z',
                lastDurationMs: 12,
                lastHttpStatus: 200,
            },
            {
                hostId: 'host-2',
                hostname: 'off.example.net',
                availability: 'disabled',
                lastCheckedAt: null,
                lastDurationMs: null,
                lastHttpStatus: null,
            },
        ],
        nextCursor: 'host-2',
        totals: page.totals,
    })
})

test('Anything else is no page', () => {
    for (const value of [
        null,
        [],
        {},
        { ...page, totals: { hosts: 1 } },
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
