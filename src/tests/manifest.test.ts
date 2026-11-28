import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { parseAppManifest } from '@rentnerproxy/app-contracts'

import openapi from '../../api/openapi.json'
import app from '../../app.config.json'

const root = join(import.meta.dir, '../..')

test('app.config.json satisfies the published manifest contract', () => {
    const source = { repositoryId: '1', commit: '0'.repeat(40) }
    for (const target of ['linux-amd64', 'linux-arm64'] as const) {
        expect(() => parseAppManifest({ ...app, target, source })).not.toThrow()
    }
})

test('Every declared migration step is a SQL file under migrations/', async () => {
    for (const { path } of app.data.migrations) {
        expect(path).toMatch(/^migrations\/.+\.sql$/u)
        expect(await Bun.file(join(root, path)).exists()).toBe(true)
    }
})

const permissions: string[] = app.permissions

test('Every operation uses a declared permission key and the UI declares its routes', () => {
    const ui = openapi['x-rentnerproxy-ui']
    expect(ui.routes).toContain('overview')
    for (const path of Object.values(openapi.paths) as {
        post: { 'x-rentnerproxy-access': { permissionKey: string } }
    }[]) {
        expect(permissions).toContain(path.post['x-rentnerproxy-access'].permissionKey)
    }
})

test('The API document carries the version of the app', () => {
    expect(openapi.info.version).toBe(app.version)
})
