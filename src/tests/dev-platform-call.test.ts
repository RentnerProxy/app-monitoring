import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startDevHost } from '../../scripts/dev/host.ts'

// The local Platform stub answers the operations the platform dev server's app UI preview
// forwards to APP_UI_DEV_API. With fixtures it needs no Linux runtime and no database.
let directory: string
let host: Awaited<ReturnType<typeof startDevHost>>

beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'monitoring-preview-'))
    await writeFile(join(directory, 'index.html'), '<!doctype html>')
    await writeFile(join(directory, 'app.js'), '')
    host = await startDevHost({ uiDirectory: directory, fixtures: true })
})

afterAll(async () => {
    await host.stop()
    await rm(directory, { recursive: true, force: true })
})

function forwardJson(body: string, headers: Record<string, string> = {}) {
    return fetch(new URL('/dev/v1/platform-call', host.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
    })
}

function forward(body: unknown, headers: Record<string, string> = {}) {
    return forwardJson(JSON.stringify(body), headers).then(
        (response) => response.json() as Promise<Record<string, any>>,
    )
}

function operation(operationId: string, payload: object, permissionKeys: string[]) {
    return { operationId, payload, idempotencyKey: 'preview-1', permissionKeys }
}

test('A forwarded read answers with the fixture policy', async () => {
    const result = await forward(
        operation('get-host-policy', { hostId: 'host-app' }, ['monitoring-read']),
    )
    expect(result.ok).toBe(true)
    expect(result.payload).toMatchObject({ hostId: 'host-app' })
})

test('The preview accepts a forwarded request up to the Platform byte limit', async () => {
    const request = operation('get-host-policy', { hostId: 'host-app' }, ['monitoring-read'])
    const body = JSON.stringify(request).padEnd(1_048_576)
    const response = await forwardJson(body)
    expect(await response.json()).toMatchObject({ ok: true, payload: { hostId: 'host-app' } })
    const refusal = await forwardJson(body + ' ').then(
        ({ status }) => status,
        // Bun may close the socket while the client is still sending the oversized body.
        (error) => error.code,
    )
    expect([413, 'ECONNRESET']).toContain(refusal)
})

test('The preview rejects a duplicate key in the forwarded payload', async () => {
    const response = await forwardJson(
        '{"operationId":"get-host-policy","idempotencyKey":"preview-1",' +
            '"permissionKeys":["monitoring-read"],"payload":{"hostId":"host-app","hostId":"host-down"}}',
    )
    expect(await response.json()).toMatchObject({
        ok: false,
        problem: { status: 400, code: 'invalidRequest' },
    })
})

test('The preview user needs the permission of the operation', async () => {
    const denied = await forward(
        operation(
            'save-host-policy',
            { hostId: 'host-app', expectedVersion: null, settings: { domain: 'app.example.net' } },
            ['monitoring-read'],
        ),
    )
    expect(denied).toMatchObject({ ok: false, problem: { status: 403, code: 'scopeDenied' } })
    const unknown = await forward(operation('drop-everything', {}, ['monitoring-write']))
    expect(unknown).toMatchObject({ ok: false, problem: { status: 404 } })
})

test('Only a server may forward operations, and only well-formed ones', async () => {
    const read = operation('get-host-policy', { hostId: 'host-app' }, ['monitoring-read'])
    for (const headers of [{ Origin: host.url.origin }, { 'Sec-Fetch-Site': 'same-origin' }]) {
        // oxlint-disable-next-line no-await-in-loop -- Each case reads its own answer.
        expect((await forward(read, headers)).problem).toMatchObject({ status: 403 })
    }
    for (const invalid of [
        { ...read, idempotencyKey: 'Not A Key' },
        { ...read, payload: [] },
        { ...read, permissionKeys: 'monitoring-read' },
    ]) {
        // oxlint-disable-next-line no-await-in-loop -- Each case reads its own answer.
        expect((await forward(invalid)).problem).toMatchObject({ status: 400 })
    }
})
