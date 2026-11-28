import { expect, test } from 'bun:test'

import openapi from '../../../../api/openapi.json'
import { readFrameTarget } from '../../../lib/bridge/fragment.ts'

test('The navigation page is the default, the host tab carries its host', () => {
    expect(readFrameTarget('#nonce=abc&slot=navigation')).toEqual({
        slot: 'navigation',
        hostId: undefined,
    })
    expect(readFrameTarget('')).toEqual({ slot: 'navigation', hostId: undefined })
    expect(readFrameTarget('#nonce=abc&slot=dashboardWidget&hostId=host-app')).toEqual({
        slot: 'navigation',
        hostId: undefined,
    })
    expect(readFrameTarget('#nonce=abc&slot=proxyHostTab&hostId=host-app')).toEqual({
        slot: 'proxyHostTab',
        hostId: 'host-app',
    })
    // The platform passes its proxy host IDs, lowercase UUIDs.
    expect(
        readFrameTarget('nonce=abc&slot=proxyHostTab&hostId=0b9e3c1e-5d2f-4c55-9a0e-1f2a3b4c5d6e')
            .hostId,
    ).toBe('0b9e3c1e-5d2f-4c55-9a0e-1f2a3b4c5d6e')
})

test('A host ID that does not match HostSelector never reaches an operation', () => {
    for (const hash of [
        '#slot=proxyHostTab',
        '#slot=proxyHostTab&hostId=',
        '#slot=proxyHostTab&hostId=Host-App',
        '#slot=proxyHostTab&hostId=-host',
        '#slot=proxyHostTab&hostId=' + 'a'.repeat(65),
        '#slot=proxyHostTab&hostId=host%2Fapp',
        '#slot=proxyHostTab&hostId=a&hostId=b',
        '#slot=proxyHostTab&slot=navigation&hostId=host-app',
    ]) {
        const target = readFrameTarget(hash)
        expect(target.hostId, hash).toBeUndefined()
    }
    const pattern = new RegExp(
        openapi.components.schemas.HostSelector.properties.hostId.pattern,
        'u',
    )
    for (const hostId of [
        'host-app',
        'a',
        'a'.repeat(64),
        '0b9e3c1e-5d2f-4c55-9a0e-1f2a3b4c5d6e',
    ]) {
        expect(pattern.test(hostId)).toBe(true)
        expect(readFrameTarget(`#slot=proxyHostTab&hostId=${hostId}`).hostId).toBe(hostId)
    }
})
