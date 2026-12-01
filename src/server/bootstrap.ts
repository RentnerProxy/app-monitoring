import {
    currentProtocolVersion,
    negotiateVersions,
    parseProtocolDocument,
} from '@rentnerproxy/app-contracts'

import { isRecord } from '@/lib/guards.ts'

import appConfig from '../../app.config.json'
import { readJson } from './json.ts'

/**
 * The protocol versions this app runs with: the lower bounds of its manifest's `requires` ranges,
 * which `negotiateVersions` derives for the platform and for the app alike. The offer is the
 * protocol this build speaks, so a manifest that asks for more than the build knows throws.
 */
export const supportedVersions = negotiateVersions(appConfig.requires, {
    platformApi: currentProtocolVersion,
    appProtocol: currentProtocolVersion,
    uiBridge: currentProtocolVersion,
})
export type SupportedVersions = typeof supportedVersions

/** The protocol version the app reports at readiness: exactly the negotiated one. */
export const protocolVersion = supportedVersions.appProtocol

export function matchesVersions(value: unknown, expected: SupportedVersions): boolean {
    return (
        isRecord(value) &&
        Object.keys(value).length === 3 &&
        value.appProtocol === expected.appProtocol &&
        value.platformApi === expected.platformApi &&
        // The app declares a UI, so a bridge version is always negotiated.
        value.uiBridge === expected.uiBridge
    )
}

function bootstrapStream() {
    const descriptor = process.env.RENTNERPROXY_APP_BOOTSTRAP_FD
    if (descriptor === '0') return Bun.stdin.stream()
    // The isolated Marketplace check passes its bootstrap on inherited fd 3.
    if (descriptor === undefined && Bun.argv.length === 3 && Bun.argv[2] === 'serve') {
        return Bun.file(3).stream()
    }
    throw new Error('Missing bootstrap')
}

/** Validate a bootstrap descriptor and keep only what the app needs. */
export function parseBootstrap(document: unknown) {
    // The contract checks the descriptor shape, socket paths and distinct credentials.
    const value = parseProtocolDocument('BootstrapDescriptor', document)
    if (
        value.appId !== appConfig.id ||
        value.runtimeProfile !== appConfig.requires.runtimeProfile ||
        // Exactly the negotiated versions: a platform that tells another version is refused.
        !matchesVersions(value.versions, supportedVersions)
    ) {
        throw new Error('Invalid bootstrap')
    }
    return {
        appId: value.appId,
        installationId: value.installationId,
        generation: value.generation,
        runtimeProfile: value.runtimeProfile,
        versions: supportedVersions,
        appSocket: value.appSocket,
        appAuthorization: Buffer.from(`Bearer ${value.appCredential}`),
        coreSocket: value.coreSocket,
        coreAuthorization: `Bearer ${value.coreCredential}`,
    }
}

export async function readBootstrap() {
    return parseBootstrap(await readJson(bootstrapStream(), 4_096))
}
