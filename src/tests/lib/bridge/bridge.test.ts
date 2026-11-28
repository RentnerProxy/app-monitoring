import { expect, test } from 'bun:test'

import { readHostContext, readPermissionKeys } from '../../../lib/bridge/bridge.ts'

const context = {
    type: 'context',
    installId: 'monitoring-fixture',
    installationGeneration: 1,
    generation: 1,
    theme: 'dark',
    locale: 'de-DE',
    route: 'overview',
    ready: true,
}

test('Permission keys are unique, sorted, at most 64 and like manifest keys', () => {
    expect(readPermissionKeys(['monitoring-read', 'monitoring-write'])).toEqual([
        'monitoring-read',
        'monitoring-write',
    ])
    // An empty list means the user holds none of the keys.
    expect(readPermissionKeys([])).toEqual([])
    const many = Array.from({ length: 64 }, (_, index) => `key-${String(index).padStart(2, '0')}`)
    expect(readPermissionKeys(many)).toEqual(many)
})

test('A host without UI bridge 1.2.0 sends no keys', () => {
    expect(readPermissionKeys(undefined)).toBeUndefined()
    expect(readHostContext(context)).toEqual({
        theme: 'dark',
        locale: 'de-DE',
        route: 'overview',
        ready: true,
        permissionKeys: undefined,
    })
})

test('Malformed keys are refused', () => {
    for (const keys of [
        ['monitoring-write', 'monitoring-read'],
        ['monitoring-read', 'monitoring-read'],
        ['Monitoring-read'],
        ['rentnerproxy.monitoring:monitoring-read'],
        ['1-key'],
        ['a'.repeat(33)],
        [''],
        [7],
        [null],
        Array.from({ length: 65 }, (_, index) => `key-${String(index).padStart(2, '0')}`),
        'monitoring-read',
        { 0: 'monitoring-read' },
        null,
    ]) {
        expect(readPermissionKeys(keys), JSON.stringify(keys)).toBeNull()
    }
})

test('Malformed keys make the whole context invalid, like a malformed theme', () => {
    expect(readHostContext({ ...context, permissionKeys: ['monitoring-read'] })).toMatchObject({
        theme: 'dark',
        permissionKeys: ['monitoring-read'],
    })
    expect(
        readHostContext({ ...context, permissionKeys: ['monitoring-write', 'monitoring-read'] }),
    ).toBeUndefined()
    expect(readHostContext({ ...context, permissionKeys: null })).toBeUndefined()
    expect(readHostContext({ ...context, theme: 'blue' })).toBeUndefined()
    expect(readHostContext({ ...context, type: 'connected' })).toBeUndefined()
})
