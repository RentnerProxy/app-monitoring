import { expect, test } from 'bun:test'
import { join } from 'node:path'

import {
    checkUiExtensions,
    currentProtocolVersion,
    negotiateVersions,
    parseAppManifest,
} from '@rentnerproxy/app-contracts'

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

test('The manifest requires protocol 1.1.0 for the handoff abort and filtered list results', () => {
    for (const range of [app.requires.platformApi, app.requires.appProtocol]) {
        expect(Bun.semver.satisfies('1.0.0', range)).toBe(false)
        expect(Bun.semver.satisfies('1.1.0', range)).toBe(true)
        expect(Bun.semver.satisfies('2.0.0', range)).toBe(false)
    }
    // A platform that still implements 1.0.0 cannot run the app.
    expect(() =>
        negotiateVersions(app.requires, {
            platformApi: '1.0.0',
            appProtocol: '1.0.0',
            uiBridge: '1.0.0',
        }),
    ).toThrow()
})

test('The manifest requires UI bridge 1.3.0, which draws the dialog with platform components', () => {
    expect(currentProtocolVersion).toBe('1.3.0')
    expect(Bun.semver.satisfies('1.2.0', app.requires.uiBridge)).toBe(false)
    expect(Bun.semver.satisfies('1.3.0', app.requires.uiBridge)).toBe(true)
    expect(Bun.semver.satisfies('2.0.0', app.requires.uiBridge)).toBe(false)
    // The platform hands each app the lower bound of its ranges.
    expect(
        negotiateVersions(app.requires, {
            platformApi: currentProtocolVersion,
            appProtocol: currentProtocolVersion,
            uiBridge: currentProtocolVersion,
        }),
    ).toEqual({ platformApi: '1.1.0', appProtocol: '1.1.0', uiBridge: '1.3.0' })
    // A platform on UI bridge 1.2.0 cannot draw the UI kit, so it cannot run the app.
    expect(() =>
        negotiateVersions(app.requires, {
            platformApi: '1.2.0',
            appProtocol: '1.2.0',
            uiBridge: '1.2.0',
        }),
    ).toThrow()
})

test('The host table gets the availability column and the Monitoring row action', () => {
    const manifest = {
        ...app,
        target: 'linux-amd64',
        source: { repositoryId: '1', commit: '0'.repeat(40) },
    }
    const extensions = checkUiExtensions(manifest, openapi)
    expect(extensions?.extensions).toEqual([
        {
            target: 'proxyHosts.table.column',
            id: 'availability',
            title: { en: 'Upstream availability', de: 'Upstream-Verfügbarkeit' },
            permission: 'monitoring-read',
            entry: 'get-host-cells',
            action: 'monitoring',
        },
        {
            target: 'proxyHosts.table.rowAction',
            id: 'monitoring',
            title: 'Monitoring',
            permission: 'monitoring-read',
            entry: 'overview',
        },
    ])
    // The row action opens the default route; the fragment names the host.
    expect(openapi['x-rentnerproxy-ui'].routes).toEqual(['overview'])
})
