import { expect, mock, test } from 'bun:test'

import {
    createIncidentPublisher,
    type OutboxEntry,
    type OutboxStore,
} from '../server/monitoring/incidents.ts'
import { PlatformApiError } from '../server/platform-client.ts'

const incident: OutboxEntry = {
    incidentId: 'outage',
    hostId: 'host-app',
    failureCode: 'upstream_unreachable',
    continuation: false,
    desired: 'open',
    delivered: null,
    blocked: null,
    attempts: 0,
    reassertions: 0,
}

const conflict = new PlatformApiError('setIncident', {
    type: 'urn:rentnerproxy:problem:idempotencyConflict',
    title: 'Idempotency key was reused.',
    status: 409,
    code: 'idempotencyConflict',
    requestId: 'request-1',
})

function setup(entry: OutboxEntry) {
    const store = {
        due: async () => [entry],
        delivered: mock<OutboxStore['delivered']>(async () => undefined),
        postpone: mock<OutboxStore['postpone']>(async () => undefined),
        block: async () => undefined,
        unblock: async () => undefined,
        hostGone: async () => false,
        nextDueAt: async () => null,
        prune: async () => undefined,
    } satisfies OutboxStore
    return store
}

test('A conflict for a repeated open assertion records the consumed reassertion', async () => {
    const store = setup({ ...incident, delivered: 'open', reassertions: 2 })
    const setIncident = mock(async () => {
        throw conflict
    })
    const publisher = createIncidentPublisher({ store, ports: { setIncident } })
    await publisher.pass()
    expect(setIncident).toHaveBeenCalledWith(
        'outage',
        'outage-open-r3',
        expect.objectContaining({ status: 'open' }),
        expect.any(AbortSignal),
    )
    expect(store.delivered).toHaveBeenCalledWith('outage', 'open', 3)
})

test('A failed resolution is postponed using the open state recorded after a conflict', async () => {
    const store = setup({ ...incident, desired: 'resolved' })
    const publisher = createIncidentPublisher({
        store,
        ports: {
            async setIncident(_, __, change) {
                if (change.status === 'open') throw conflict
                throw new Error('Temporarily unavailable')
            },
        },
        random: () => 1,
        limits: { retryMinMs: 2000 },
    })
    await publisher.pass()
    expect(store.delivered).toHaveBeenCalledWith('outage', 'open', 0)
    expect(store.postpone).toHaveBeenCalledWith(
        expect.objectContaining({ incidentId: 'outage', desired: 'resolved', delivered: 'open' }),
        2000,
    )
})
