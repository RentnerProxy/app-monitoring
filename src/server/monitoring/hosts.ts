import type { SQL } from 'bun'

import type { HostStore, ListedHost } from './types.ts'

function toHost(row: Record<string, unknown>): ListedHost {
    return {
        hostId: String(row.host_id),
        hostname: String(row.hostname),
        enabled: row.enabled === true,
        domains: Array.isArray(row.domains) ? row.domains.map(String) : [],
        revision: String(row.revision),
        probeRevision: typeof row.probe_revision === 'string' ? row.probe_revision : null,
    }
}

/** The host cache over `app.proxy_hosts`. */
export function createHostStore(sql: SQL): HostStore {
    return {
        async upsertHosts(hosts, stamp) {
            if (hosts.length === 0) return
            const rows = hosts.map((host) => ({
                host_id: host.hostId,
                hostname: host.hostname,
                enabled: host.enabled,
                domains: host.domains,
                revision: host.revision,
                probe_revision: host.probeRevision,
            }))
            await sql`
                INSERT INTO app.proxy_hosts
                    (host_id, hostname, enabled, domains, revision, probe_revision, listed_at)
                SELECT t.host_id, t.hostname, t.enabled, t.domains, t.revision, t.probe_revision,
                    ${stamp}
                FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS t(
                    host_id text, hostname text, enabled boolean, domains jsonb, revision text,
                    probe_revision text
                )
                ON CONFLICT (host_id) DO UPDATE SET
                    hostname = excluded.hostname, enabled = excluded.enabled,
                    domains = excluded.domains, revision = excluded.revision,
                    probe_revision = excluded.probe_revision, listed_at = excluded.listed_at,
                    missing_since = NULL`
        },

        async markMissing(stamp) {
            await sql`
                UPDATE app.proxy_hosts
                SET missing_since = coalesce(missing_since, clock_timestamp())
                WHERE listed_at < ${stamp}`
        },

        async readHost(hostId) {
            const [row] = await sql`
                SELECT host_id, hostname, enabled, domains, revision, probe_revision
                FROM app.proxy_hosts WHERE host_id = ${hostId} AND missing_since IS NULL`
            return row ? toHost(row) : null
        },
    }
}
