import { expect, test } from 'bun:test'

import app from '../../app.config.json'
import {
    matchesVersions,
    parseBootstrap,
    protocolVersion,
    supportedVersions,
} from '../server/bootstrap.ts'

const negotiated = { appProtocol: '1.1.0', platformApi: '1.1.0', uiBridge: '1.2.0' }

function descriptor(versions: Record<string, string> = negotiated) {
    return {
        formatVersion: 1,
        appId: app.id,
        installationId: 'monitoring-fixture',
        generation: 1,
        runtimeProfile: app.requires.runtimeProfile,
        versions,
        appSocket: '/run/app/app.sock',
        coreSocket: '/run/app/core.sock',
        appCredential: 'a'.repeat(43),
        coreCredential: 'b'.repeat(43),
    }
}

test('The app runs with the lower bounds of its manifest ranges and reports exactly 1.1.0', () => {
    expect(supportedVersions).toEqual(negotiated)
    expect(protocolVersion).toBe('1.1.0')
})

test('The bootstrap accepts exactly the negotiated versions', () => {
    const accepted = parseBootstrap(descriptor())
    expect(accepted.versions).toEqual(negotiated)
    expect(accepted.installationId).toBe('monitoring-fixture')
})

test('The bootstrap rejects 1.0.0 and every version that is not the negotiated one', () => {
    const others = [
        { appProtocol: '1.0.0', platformApi: '1.0.0', uiBridge: '1.0.0' },
        { ...negotiated, appProtocol: '1.0.0' },
        { ...negotiated, platformApi: '1.0.0' },
        { ...negotiated, uiBridge: '1.0.0' },
        // UI bridge 1.1.0 sends no permission keys.
        { ...negotiated, uiBridge: '1.1.0' },
        // A newer version of major 1 is valid for the document but not what the app negotiated.
        { ...negotiated, appProtocol: '1.2.0' },
        { appProtocol: '1.1.0', platformApi: '1.1.0' },
    ]
    for (const versions of others) {
        expect(() => parseBootstrap(descriptor(versions))).toThrow()
    }
})

test('The platform context must carry the negotiated versions too', () => {
    expect(matchesVersions(negotiated, supportedVersions)).toBe(true)
    expect(matchesVersions({ ...negotiated, platformApi: '1.0.0' }, supportedVersions)).toBe(false)
    expect(matchesVersions({ ...negotiated, extra: '1.1.0' }, supportedVersions)).toBe(false)
    expect(matchesVersions(null, supportedVersions)).toBe(false)
})
