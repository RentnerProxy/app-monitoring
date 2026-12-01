import { expect, test } from 'bun:test'

import { parseProtocolDocument } from '@rentnerproxy/app-contracts'

import app from '../../app.config.json'
import { createHandler, type AppServices } from '../server/http.ts'
import { OperationError } from '../server/monitoring/operations.ts'

const credential = 'Bearer ' + 'c'.repeat(43)
const scope = {
    Authorization: credential,
    'X-App-Installation': 'monitoring-fixture',
    'X-App-Generation': '3',
}

function handler(services?: Partial<AppServices>) {
    const logs: string[] = []
    const handle = createHandler({
        appAuthorization: Buffer.from(credential),
        installationId: 'monitoring-fixture',
        generation: '3',
        services: services && {
            operation: async () => ({}),
            provider: async () => ({}),
            ...services,
        },
        log: (event) => logs.push(event),
    })
    return {
        logs,
        call: (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
            handle(
                new Request('http://app' + path, {
                    ...init,
                    headers: { ...scope, ...init.headers },
                }),
            ),
    }
}

const json = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' },
}

test('Every request must carry the installation credential, installation and generation', async () => {
    const { call } = handler()
    for (const headers of [
        { Authorization: 'Bearer ' + 'd'.repeat(43) },
        { Authorization: '' },
        { 'X-App-Installation': 'other' },
        { 'X-App-Generation': '2' },
    ]) {
        const response = await call('/app/v1/health', { headers })
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ code: 'scopeDenied' })
    }
    expect((await call('/app/v1/health')).status).toBe(200)
})

test('Readiness registers the monitoring provider and is a valid SDK document', async () => {
    const { call } = handler()
    const body = parseProtocolDocument('AppReadiness', await (await call('/app/v1/ready')).json())
    expect(body).toMatchObject({
        ready: true,
        protocolVersion: '1.1.0',
        dataVersion: app.data.targetVersion,
        providers: [{ id: 'monitoring', profile: 'monitoring', version: '1.0.0' }],
    })
    // Without storage the app is still ready: the packaging checks run it without a database.
    const degraded = await handler(undefined).call('/app/v1/ready')
    expect(degraded.status).toBe(200)
})

test('Without storage the operations and the provider answer 503, unknown ones 404', async () => {
    const { call } = handler(undefined)
    const operation = await call('/app/v1/api/get-overview', { ...json, body: '{}' })
    expect(operation.status).toBe(503)
    expect(await operation.json()).toMatchObject({ code: 'unavailable' })
    const provider = await call('/app/v1/providers/monitoring', {
        ...json,
        body: JSON.stringify({ profile: 'monitoring', payload: { limit: 10 } }),
    })
    expect(provider.status).toBe(503)
    expect((await call('/app/v1/api/other', { ...json, body: '{}' })).status).toBe(404)
    expect((await call('/app/v1/providers/other', { ...json, body: '{}' })).status).toBe(404)
})

test('An operation call needs POST, an idempotency key and a JSON body', async () => {
    const { call } = handler({})
    expect((await call('/app/v1/api/get-overview')).status).toBe(405)
    const noKey = await call('/app/v1/api/get-overview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
    })
    expect(noKey.status).toBe(400)
    const badKey = await call('/app/v1/api/get-overview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'Not A Key' },
        body: '{}',
    })
    expect(badKey.status).toBe(400)
    const text = await call('/app/v1/api/get-overview', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'Idempotency-Key': 'key-1' },
        body: '{}',
    })
    expect(text.status).toBe(415)
    const broken = await call('/app/v1/api/get-overview', { ...json, body: '{"limit":' })
    expect(broken.status).toBe(400)
    expect((await call('/app/v1/api/get-overview?x=1', { ...json, body: '{}' })).status).toBe(404)
})

test('The app accepts exactly one MiB of UTF-8 JSON and rejects a body one byte larger', async () => {
    const { call } = handler({})
    const path = '/app/v1/api/get-overview'
    const empty = '{"cursor":""}'
    const cursor = 'é'.repeat((1_048_576 - empty.length - 1) / 2) + 'a'
    const body = JSON.stringify({ cursor })
    expect(Buffer.byteLength(body)).toBe(1_048_576)
    expect((await call(path, { ...json, body })).status).toBe(200)
    expect((await call(path, { ...json, body: body + ' ' })).status).toBe(400)
})

test('Duplicate keys are rejected within any object before an operation sees the payload', async () => {
    const { call } = handler({})
    const path = '/app/v1/api/get-overview'
    for (const body of [
        '{"limit":1,"limit":2}',
        String.raw`{"nested":[{"limit":1,"\u006cimit":2}]}`,
        String.raw`{"nested":[{"😀":1,"\ud83d\ude00":2}]}`,
    ]) {
        // oxlint-disable-next-line no-await-in-loop -- Each case reads its own response.
        expect((await call(path, { ...json, body })).status).toBe(400)
    }
    const body = String.raw`{"limit":1,"nested":[{"limit":2},{"limit":3}],"text":"\"{}[]:"}`
    expect((await call(path, { ...json, body })).status).toBe(200)
})

test('An operation result is returned, a refusal keeps its status, a bug shows no details', async () => {
    const seen: [string, unknown][] = []
    const { call, logs } = handler({
        operation: async (id, input) => {
            seen.push([id, input])
            if (id === 'get-host-policy')
                throw new OperationError(404, 'hostNotFound', 'Unknown host')
            if (id === 'get-host-history') throw new Error('password=secret at 10.0.0.1')
            return { ok: true }
        },
    })
    const ok = await call('/app/v1/api/get-overview', { ...json, body: '{"limit":5}' })
    expect(await ok.json()).toEqual({ ok: true })
    expect(seen).toEqual([['get-overview', { limit: 5 }]])
    const refused = await call('/app/v1/api/get-host-policy', { ...json, body: '{}' })
    expect(refused.status).toBe(404)
    expect(refused.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await refused.json()).toMatchObject({ code: 'hostNotFound', title: 'Unknown host' })
    const failed = await call('/app/v1/api/get-host-history', { ...json, body: '{}' })
    expect(failed.status).toBe(500)
    expect(JSON.stringify(await failed.json())).not.toContain('secret')
    expect(logs).toEqual(['request.failed'])
})

test('The provider route serves only the registered provider and the SDK request', async () => {
    const bodies: unknown[] = []
    const { call } = handler({
        provider: async (body) => {
            bodies.push(body)
            return { profile: 'monitoring', payload: { samples: [] } }
        },
    })
    const request = { profile: 'monitoring', payload: { limit: 10 } }
    const ok = await call('/app/v1/providers/monitoring', {
        ...json,
        body: JSON.stringify(request),
    })
    expect(ok.status).toBe(200)
    expect(bodies).toEqual([request])
    expect((await call('/app/v1/providers/dns', { ...json, body: '{}' })).status).toBe(404)
    expect((await call('/app/v1/providers/monitoring')).status).toBe(405)
})
