import type { ProtocolDocument } from '@rentnerproxy/app-contracts'

import appConfig from '../../app.config.json'
import { buildMonitoringExport, exportDigest, type ExportRows } from './monitoring-export.ts'

/**
 * The state of the stub platform that outlives one app process: who owns built-in monitoring, the
 * app incidents and what they notified, and the idempotency records. A test passes the same state
 * to the next runtime, which is how a restart of the app against one platform is simulated.
 */
type IncidentChange = ProtocolDocument<'AppIncidentChange'>

export interface DevIncident {
    key: string
    status: 'open' | 'resolved'
    category: string
    severity: string
    title: string
    message: string
    resourceId: string
    /** The incident took over a built-in outage that was open at the commit. */
    continuation: boolean
    resolution?: 'resourceUnavailable'
}

/**
 * What the channels were told. `opened` announces an outage and `continued` takes a built-in
 * outage over without announcing it again. `resolved` is the recovery notice, and
 * `resourceUnavailable` an end the platform chose, which notifies nobody.
 */
export interface DevIncidentEvent {
    event: 'opened' | 'continued' | 'resolved' | 'resourceUnavailable'
    key: string
    resourceId: string
}

export interface AbortRecord {
    digest: string
    reason: string
    detail: string | undefined
}

export interface DevHandoffOptions {
    /** False when the platform has no source for monitoring yet: begin answers 404. */
    offered?: boolean
    /** The built-in rows the export carries. Defaults to a platform without monitoring rows. */
    rows?: ExportRows
    rowsPerPart?: number
    /** Complete parts instead of rows, for exports that violate the format. */
    parts?: readonly unknown[]
}

interface Fault {
    operation: string
    status: number
    code: string
    /** Calls to let through before the fault applies. */
    skip: number
    remaining: number
}

export interface DevPlatformState {
    handoff: {
        offered: boolean
        parts: unknown[]
        digest: string
        owner: 'platform' | 'exported' | 'committed'
        /** Built-in outages that were open at the commit, with the host of each. */
        frozenOutages: Map<string, string>
        begins: number
        commits: number
        /** Aborts that returned the domain to the platform, and what each one said. */
        aborts: AbortRecord[]
        /** The last refusal of this installation. A commit clears it. */
        refusal: { reason: string; at: string } | null
        partReads: number[]
        keys: Map<string, string>
    }
    incidents: Map<string, DevIncident>
    events: DevIncidentEvent[]
    /** Idempotency records by operation and key, replayed for the same input. */
    receipts: Map<string, { fingerprint: string; reply: () => Response }>
    faults: Fault[]
    /** The platform keeps no app incident while notifications are paused after a restore. */
    notificationsPaused: boolean
    /** Requests by operation name, to prove that a retry did not repeat a change. */
    calls: Map<string, number>
    /** The idempotency key of every request that carried one, also those that failed. */
    keysSeen: { operation: string; key: string }[]
}

/**
 * Copy the parts completely, rows included: the digest binds the content the platform captured, so
 * a later change of the caller's rows must not change what a part reads.
 */
function snapshot(parts: readonly unknown[]): unknown[] {
    return structuredClone([...parts])
}

export function createDevPlatformState({
    offered = true,
    rows,
    rowsPerPart,
    parts,
}: DevHandoffOptions = {}): DevPlatformState {
    const exported = snapshot(parts ?? buildMonitoringExport(rows, rowsPerPart))
    return {
        handoff: {
            offered,
            parts: exported,
            digest: exportDigest('monitoring', exported),
            owner: 'platform',
            frozenOutages: new Map(),
            begins: 0,
            commits: 0,
            aborts: [],
            refusal: null,
            partReads: [],
            keys: new Map(),
        },
        incidents: new Map(),
        events: [],
        receipts: new Map(),
        faults: [],
        notificationsPaused: false,
        calls: new Map(),
        keysSeen: [],
    }
}

const domain = 'monitoring'

type Status = (
    | { domain: typeof domain; state: 'platform' }
    | { domain: typeof domain; state: 'exported'; digest: string; partCount: number }
    | { domain: typeof domain; state: 'committed'; digest: string }
) & {
    offered?: boolean
    refused?: { reason: string; at: string } | null
}

/**
 * The status as the platform answers it. `offered` and `refused` go only to an app that
 * negotiated platform API 1.1.0: an older reader rejects members it does not know. A recorded
 * handoff answers begin, so it counts as offered, as does a source that can export.
 */
export function handoffStatus({ handoff }: DevPlatformState, reportsAvailability = false): Status {
    const base: Status =
        handoff.owner === 'exported'
            ? {
                  domain,
                  state: 'exported',
                  digest: handoff.digest,
                  partCount: handoff.parts.length,
              }
            : handoff.owner === 'committed'
              ? { domain, state: 'committed', digest: handoff.digest }
              : { domain, state: 'platform' }
    if (!reportsAvailability) return base
    return {
        ...base,
        offered: handoff.owner !== 'platform' || handoff.offered,
        refused: handoff.owner === 'committed' ? null : handoff.refusal,
    }
}

/** Fence the platform and fix the export, or repeat the answer; null without a source. */
export function beginHandoff(state: DevPlatformState, reportsAvailability = false): Status | null {
    const { handoff } = state
    if (handoff.owner === 'platform') {
        if (!handoff.offered) return null
        handoff.owner = 'exported'
        handoff.begins += 1
    }
    return handoffStatus(state, reportsAvailability)
}

export function readHandoffPart(state: DevPlatformState, digest: string, sequence: number) {
    const { handoff } = state
    if (handoff.owner !== 'exported' || sequence >= handoff.parts.length) return 'missing'
    if (digest !== handoff.digest) return 'conflict'
    handoff.partReads.push(sequence)
    return { sequence, part: handoff.parts[sequence] }
}

/**
 * Transfer ownership once. The built-in outages that were open at the commit are frozen: only an
 * app incident under the same key and for the same host continues one.
 */
export function commitHandoff(
    state: DevPlatformState,
    digest: string,
    reportsAvailability = false,
) {
    const { handoff } = state
    if (handoff.owner === 'platform') return 'missing'
    if (digest !== handoff.digest) return 'conflict'
    if (handoff.owner === 'exported') {
        handoff.owner = 'committed'
        handoff.commits += 1
        handoff.refusal = null
        const policies = new Map<string, string>()
        for (const part of handoff.parts as { kind?: string; rows?: unknown[][] }[]) {
            if (part.kind === 'policies') {
                for (const row of part.rows ?? []) policies.set(String(row[0]), String(row[1]))
            }
        }
        for (const part of handoff.parts as { kind?: string; rows?: unknown[][] }[]) {
            if (part.kind !== 'incidents') continue
            for (const row of part.rows ?? []) {
                const host = policies.get(String(row[1]))
                if (row[8] === null && host !== undefined) {
                    handoff.frozenOutages.set(String(row[0]), host)
                }
            }
        }
    }
    return handoffStatus(state, reportsAvailability)
}

/** The platform returns the domain: an abort, as when the installation is removed. */
export function abortHandoff(state: DevPlatformState) {
    if (state.handoff.owner === 'exported') state.handoff.owner = 'platform'
}

/**
 * The app refuses its export, like the platform's abort: only before the commit, only for the
 * export it was given. Without a handoff there is nothing to undo and nothing is recorded, so a
 * repeat after a completed abort is no new refusal. The domain returns to the platform.
 */
export function refuseHandoff(
    state: DevPlatformState,
    record: AbortRecord,
): 'platform' | 'committed' | 'conflict' {
    const { handoff } = state
    if (handoff.owner === 'platform') return 'platform'
    if (handoff.owner === 'committed') return 'committed'
    if (handoff.digest !== record.digest) return 'conflict'
    handoff.owner = 'platform'
    handoff.aborts.push(record)
    handoff.refusal = { reason: record.reason, at: new Date().toISOString() }
    return 'platform'
}

export type IncidentResult =
    { ok: true } | { ok: false; status: number; code: string; title: string }

const declared = new Map<string, { resource: string }>(
    (appConfig.incidentCategories ?? []).map(({ id, resource }) => [id, { resource }]),
)

/**
 * Apply one asserted state like the platform: a repeated state changes nothing, a built-in outage
 * is continued only under its own key for its own host after the commit, and a continuation keeps
 * its host and category.
 */
export function setIncident(
    state: DevPlatformState,
    key: string,
    change: IncidentChange,
    isListed: (hostId: string) => boolean,
): IncidentResult {
    const current = state.incidents.get(key)
    if (change.status === 'resolved') {
        if (current?.status !== 'open' || state.notificationsPaused) {
            if (state.notificationsPaused) state.incidents.delete(key)
            return { ok: true }
        }
        current.status = 'resolved'
        state.events.push({ event: 'resolved', key, resourceId: current.resourceId })
        return { ok: true }
    }
    const category = declared.get(change.category)
    if (!category) {
        return {
            ok: false,
            status: 409,
            code: 'incidentCategoryUndeclared',
            title: 'Incident category is not declared by the app.',
        }
    }
    if ((category.resource === 'proxyHost') !== (change.resourceId !== undefined)) {
        return { ok: false, status: 400, code: 'invalidRequest', title: 'Invalid App API request.' }
    }
    // The grant decides before the host's existence: an uncovered host never reveals itself.
    if (change.resourceId !== undefined && !isListed(change.resourceId)) {
        return { ok: false, status: 404, code: 'notFound', title: 'App resource is unavailable.' }
    }
    if (state.notificationsPaused) return { ok: true }
    const resourceId = change.resourceId ?? ''
    if (current?.status === 'open') {
        if (
            current.continuation &&
            (current.category !== change.category || current.resourceId !== resourceId)
        ) {
            return {
                ok: false,
                status: 409,
                code: 'incidentContinuationConflict',
                title: 'A continued built-in incident keeps its host and category.',
            }
        }
        if (current.category === change.category && current.resourceId === resourceId) {
            Object.assign(current, {
                severity: change.severity,
                title: change.title,
                message: change.message,
            })
            return { ok: true }
        }
        current.status = 'resolved'
        state.events.push({ event: 'resolved', key, resourceId: current.resourceId })
    }
    const { handoff } = state
    const continues = handoff.owner === 'committed' && handoff.frozenOutages.get(key) === resourceId
    if (continues) handoff.frozenOutages.delete(key)
    state.incidents.set(key, {
        key,
        status: 'open',
        category: change.category,
        severity: change.severity,
        title: change.title,
        message: change.message,
        resourceId,
        continuation: continues,
    })
    state.events.push({ event: continues ? 'continued' : 'opened', key, resourceId })
    return { ok: true }
}

/** A host that no longer exists: its open incidents end without a notice, as the platform does. */
export function removeHostIncidents(state: DevPlatformState, hostId: string) {
    for (const incident of state.incidents.values()) {
        if (incident.status !== 'open' || incident.resourceId !== hostId) continue
        incident.status = 'resolved'
        incident.resolution = 'resourceUnavailable'
        state.events.push({ event: 'resourceUnavailable', key: incident.key, resourceId: hostId })
    }
    // A built-in outage of the removed host ends silently with it.
    for (const [key, host] of state.handoff.frozenOutages) {
        if (host === hostId) state.handoff.frozenOutages.delete(key)
    }
}

/**
 * Fix another export, as when the domain was returned and exported again after the built-in state
 * changed. An export that is open stays with its digest until it is returned.
 */
export function replaceHandoffExport(
    state: DevPlatformState,
    { rows, rowsPerPart, parts }: DevHandoffOptions,
) {
    const exported = snapshot(parts ?? buildMonitoringExport(rows, rowsPerPart))
    state.handoff.parts = exported
    state.handoff.digest = exportDigest('monitoring', exported)
}
