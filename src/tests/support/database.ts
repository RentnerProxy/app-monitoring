import { randomBytes } from 'node:crypto'

import { SQL } from 'bun'

import { dropDevDatabase, provisionDevDatabase } from '../../../scripts/dev/database.ts'

/** A disposable PostgreSQL superuser URL, for example from the CI service container. */
export const adminUrl = process.env.APP_TEST_DATABASE_URL

/**
 * The admin URL with its identity repeated as query parameters, which Bun reads first. Identity
 * parameters the URL already carries stay; the user and database of the URL fill in only the
 * missing ones.
 */
export function queryAdminUrl(url: string) {
    const admin = new URL(url)
    if (!admin.searchParams.has('user')) {
        admin.searchParams.set('user', decodeURIComponent(admin.username) || 'postgres')
    }
    if (!admin.searchParams.has('dbname')) {
        // The pathname keeps its percent encoding; the parameter is encoded again when set.
        admin.searchParams.set('dbname', decodeURIComponent(admin.pathname.slice(1)) || 'postgres')
    }
    return admin.href
}

/**
 * Provision an app database like the platform does (runtime role, schema owner, migrations), run
 * the test with a client of the runtime role and drop the database afterwards.
 */
export async function withAppDatabase(run: (sql: SQL, url: string) => Promise<void>) {
    if (!adminUrl) throw new Error('APP_TEST_DATABASE_URL is not set')
    const name = 'test_' + randomBytes(6).toString('hex')
    try {
        const url = await provisionDevDatabase(queryAdminUrl(adminUrl), name)
        const sql = new SQL({ adapter: 'postgres', url, connectionTimeout: 5, max: 4 })
        try {
            await run(sql, url)
        } finally {
            await sql.close()
        }
    } finally {
        await dropDevDatabase(adminUrl, name)
    }
}
