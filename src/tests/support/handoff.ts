import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { parseProtocolDocument } from '@rentnerproxy/app-contracts'
import type { SQL } from 'bun'

import app from '../../../app.config.json'
import { startDevCore } from '../../../scripts/dev/core.ts'
import { buildMonitoringExport, type ExportRows } from '../../../scripts/dev/monitoring-export.ts'
import {
    createDevPlatformState,
    type DevHandoffOptions,
    type DevPlatformState,
} from '../../../scripts/dev/platform-state.ts'
import type { DevHost } from '../../../scripts/dev/core.ts'
import { createPlatformClient } from '../../server/platform-client.ts'
import { createPlatformPorts, type PlatformPorts } from '../../server/monitoring/platform.ts'
import { withAppDatabase } from './database.ts'

type Row = (string | number | boolean | null)[]

/** The moment the fixture is dated from, so that the same export is built every time. */
const base = Date.now()

/** A UTC time `agoMs` in the past with microseconds, as the export writes it. */
export function stamp(agoMs: number, micros = 123) {
    return new Date(base - agoMs)
        .toISOString()
        .replace(/\.(\d{3})Z$/u, `.$1${String(micros).padStart(3, '0')}Z`)
}

export const ids = {
    appPolicy: '01900000-0000-7000-8000-000000000001',
    downPolicy: '01900000-0000-7000-8000-000000000002',
    slowPolicy: '01900000-0000-7000-8000-000000000003',
    gonePolicy: '01900000-0000-7000-8000-000000000004',
    appVersion: '01900000-0000-7000-8000-0000000000a1',
    downVersion: '01900000-0000-7000-8000-0000000000a2',
    slowVersion: '01900000-0000-7000-8000-0000000000a3',
    goneVersion: '01900000-0000-7000-8000-0000000000a4',
    openOutage: '01900000-0000-7000-8000-0000000000b1',
    recoveredOutage: '01900000-0000-7000-8000-0000000000b2',
    changedOutage: '01900000-0000-7000-8000-0000000000b3',
    goneOutage: '01900000-0000-7000-8000-0000000000b4',
    observation: (index: number) =>
        `01900000-0000-7000-8000-00000000c${String(index).padStart(3, '0')}`,
} as const

interface PolicyOptions {
    id: string
    version: string
    host: string
    domain: string
    enabled?: boolean
    timeoutMs?: number
    recoveryThreshold?: number
    state: 'unknown' | 'healthy' | 'unhealthy'
    lastCode: string | null
    lastOutcome?: 'healthy' | 'unhealthy' | null
}

function policy(options: PolicyOptions): Row {
    const { id, version, host, domain, state, lastCode } = options
    return [
        id,
        host,
        domain,
        options.enabled ?? true,
        30,
        options.timeoutMs ?? 3_000,
        200,
        3,
        options.recoveryThreshold ?? 2,
        7,
        1_440,
        100,
        version,
        state,
        0,
        0,
        null,
        null,
        state === 'unknown' ? null : stamp(40_000),
        options.lastOutcome ?? (state === 'unknown' ? null : state),
        lastCode,
        state === 'unknown' ? null : 12,
        lastCode === 'expected_status' ? 200 : null,
        stamp(-1_000),
        stamp(86_400_000),
        stamp(40_000, 456),
    ]
}

function observation(index: number, policyId: string, version: string, ok: boolean): Row {
    return [
        ids.observation(index),
        policyId,
        version,
        stamp(3_600_000 - index * 30_000, index),
        ok ? 'healthy' : 'unhealthy',
        ok ? 'expected_status' : 'upstream_unreachable',
        ok ? 12 : 7,
        ok ? 200 : null,
    ]
}

/**
 * Rows of a built-in monitoring database as a version 1 export carries them: a healthy host, a
 * host with an open outage (the frozen one the app has to continue), a switched-off host with
 * closed outages of both reasons and, on request, a host that is gone with an open outage.
 */
export function exportRows({ goneHost = false }: { goneHost?: boolean } = {}): ExportRows {
    const policies = [
        policy({
            id: ids.appPolicy,
            version: ids.appVersion,
            host: 'host-app',
            domain: 'app.example.net',
            state: 'healthy',
            lastCode: 'expected_status',
        }),
        policy({
            id: ids.downPolicy,
            version: ids.downVersion,
            host: 'host-down',
            domain: 'down.example.net',
            recoveryThreshold: 1,
            state: 'unhealthy',
            lastCode: 'upstream_unreachable',
        }),
        policy({
            id: ids.slowPolicy,
            version: ids.slowVersion,
            host: 'host-slow',
            domain: 'slow.example.net',
            enabled: false,
            // Above the 8 s of the probe contract: kept as configured, probed with the cap.
            timeoutMs: 10_000,
            state: 'unknown',
            lastCode: null,
        }),
    ]
    const observations = [
        ...[0, 1, 2, 3].map((index) => observation(index, ids.appPolicy, ids.appVersion, true)),
        ...[4, 5, 6].map((index) => observation(index, ids.downPolicy, ids.downVersion, false)),
        observation(7, ids.slowPolicy, ids.slowVersion, true),
    ]
    const incidents: Row[] = [
        [
            ids.recoveredOutage,
            ids.appPolicy,
            stamp(7_200_000, 1),
            stamp(7_100_000, 2),
            stamp(6_000_000, 3),
            stamp(5_900_000, 4),
            'upstream_timeout',
            'expected_status',
            'recovered',
            stamp(5_900_000, 4),
        ],
        [
            ids.changedOutage,
            ids.slowPolicy,
            stamp(9_000_000, 5),
            stamp(8_900_000, 6),
            null,
            null,
            'tls_failed',
            null,
            'policy_changed',
            stamp(8_000_000, 7),
        ],
        [
            ids.openOutage,
            ids.downPolicy,
            stamp(3_000_000, 8),
            stamp(2_900_000, 9),
            null,
            null,
            'upstream_unreachable',
            null,
            null,
            null,
        ],
    ]
    if (goneHost) {
        policies.push(
            policy({
                id: ids.gonePolicy,
                version: ids.goneVersion,
                host: 'host-gone',
                domain: 'gone.example.net',
                state: 'unhealthy',
                lastCode: 'upstream_unreachable',
            }),
        )
        incidents.push([
            ids.goneOutage,
            ids.gonePolicy,
            stamp(3_000_000, 1),
            stamp(2_900_000, 2),
            null,
            null,
            'upstream_unreachable',
            null,
            null,
            null,
        ])
    }
    return { policies, observations, incidents }
}

/** The parts of the realistic export, cut into several parts per kind. */
export function exportParts(options?: Parameters<typeof exportRows>[0], rowsPerPart = 3) {
    return buildMonitoringExport(exportRows(options), rowsPerPart)
}

export const platformHosts: DevHost[] = [
    { id: 'host-app', hostname: 'app.example.net' },
    { id: 'host-down', hostname: 'down.example.net' },
    { id: 'host-slow', hostname: 'slow.example.net' },
]

export interface HandoffHarness {
    sql: SQL
    url: string
    core: ReturnType<typeof startDevCore>
    state: DevPlatformState
    ports: PlatformPorts
}

interface HarnessOptions {
    handoff?: DevHandoffOptions
    hosts?: readonly DevHost[]
    /** Continue on the platform state and database of an earlier harness. */
    state?: DevPlatformState
    generation?: number
}

/**
 * A provisioned app database and a stub Platform whose handoff and incidents behave like the
 * platform's, with the typed ports of the app on top. Linux only: the stub listens on a Unix socket.
 */
export async function withHandoffHarness(
    options: HarnessOptions,
    run: (harness: HandoffHarness) => Promise<void>,
) {
    await withAppDatabase(async (sql, url) => {
        await runWithPlatform(sql, url, options, run)
    })
}

/** A stub Platform for an existing database: the app restarted against the same platform. */
export async function runWithPlatform(
    sql: SQL,
    url: string,
    options: HarnessOptions,
    run: (harness: HandoffHarness) => Promise<void>,
) {
    const directory = await mkdtemp('/tmp/rentnerproxy-handoff-')
    const credential = randomBytes(32).toString('base64url')
    const state = options.state ?? createDevPlatformState(options.handoff)
    const generation = options.generation ?? 1
    const core = startDevCore({
        socket: join(directory, 'core.sock'),
        credential,
        hosts: options.hosts ?? platformHosts,
        state,
        context: parseProtocolDocument('PlatformContext', {
            appId: app.id,
            installationId: 'monitoring-fixture',
            generation,
            runtimeProfile: app.requires.runtimeProfile,
            versions: { appProtocol: '1.1.0', platformApi: '1.1.0', uiBridge: '1.2.0' },
            capabilities: app.capabilities,
        }),
    })
    try {
        const client = createPlatformClient({
            coreSocket: join(directory, 'core.sock'),
            coreAuthorization: 'Bearer ' + credential,
            installationId: 'monitoring-fixture',
            generation,
        })
        await run({ sql, url, core, state, ports: createPlatformPorts(client) })
    } finally {
        await core.stop()
        await rm(directory, { recursive: true, force: true })
    }
}
