import { expect, test } from 'bun:test'

import openapi from '../../api/openapi.json'
import app from '../../app.config.json'
import { validateJson } from '../lib/json-schema.ts'
import { operationIds } from '../server/monitoring/operations.ts'

type Json = Record<string, unknown>
interface Operation {
    operationId: string
    'x-rentnerproxy-access': {
        permissionKey: string
        resource?: { capability: { id: string; scope: string }; resourceIdField: string }
    }
    requestBody: { content: { 'application/json': { schema: Json } } }
    responses: { '200': { content: { 'application/json': { schema: Json } } } }
}

const paths = openapi.paths as unknown as Record<string, { post: Operation }>
const document = openapi as unknown as Json

// The platform gateway compiles each request and response schema within these budgets and drops
// an operation whose schema exceeds them or uses another keyword (core/src/app_manager/ui).
const budget = {
    nodes: 192,
    bytes: 32 * 1024,
    patterns: 8,
    depth: 20,
    patternBytes: 1024,
    listed: 100,
}
const keywords = {
    expanded: new Set([
        'type',
        'const',
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
        'minProperties',
        'maxProperties',
    ]),
    children: new Set([
        'properties',
        'items',
        'additionalProperties',
        'allOf',
        'anyOf',
        'oneOf',
        'prefixItems',
    ]),
    ignored: new Set(['title', 'description', 'default', 'examples', 'example', 'deprecated']),
}

/** The gateway's schema expansion accounting: nodes, bytes and patterns of one expanded schema. */
function expand(
    schema: unknown,
    used: { nodes: number; bytes: number; patterns: number },
    depth = 0,
): void {
    if (depth > budget.depth) throw new Error('Schema is nested too deeply')
    used.nodes += 1
    used.bytes += 16
    if (typeof schema === 'boolean') return
    const fields = schema as Json
    if (typeof fields.$ref === 'string') {
        const name = fields.$ref.replace('#/components/schemas/', '')
        if (Object.keys(fields).length !== 1 || !fields.$ref.startsWith('#/components/schemas/')) {
            throw new Error('A reference stands alone')
        }
        const target = (openapi.components.schemas as Json)[name]
        if (!target) throw new Error(`Unknown reference ${name}`)
        return expand(target, used, depth + 1)
    }
    const literal = (value: unknown): void => {
        used.bytes += 16
        if (typeof value === 'string') used.bytes += value.length
        else if (Array.isArray(value)) for (const item of value) literal(item)
        else if (value && typeof value === 'object') {
            for (const [name, item] of Object.entries(value)) {
                used.bytes += name.length
                literal(item)
            }
        }
    }
    for (const [key, value] of Object.entries(fields)) {
        used.bytes += key.length
        if (key === 'properties') {
            for (const [name, child] of Object.entries(value as Json)) {
                used.bytes += name.length
                expand(child, used, depth + 1)
            }
        } else if (key === 'items' || key === 'additionalProperties') {
            expand(value, used, depth + 1)
        } else if (keywords.children.has(key)) {
            for (const child of value as unknown[]) expand(child, used, depth + 1)
        } else if (keywords.expanded.has(key)) {
            literal(value)
        } else if (key === 'pattern') {
            if ((value as string).length > budget.patternBytes) throw new Error('Pattern too long')
            used.patterns += 1
            literal(value)
        } else if (key === 'enum' || key === 'required') {
            if ((value as unknown[]).length > budget.listed) throw new Error('List too long')
            literal(value)
        } else if (!keywords.ignored.has(key)) {
            throw new Error(`The gateway rejects the keyword ${key}`)
        }
    }
}

const schemas = Object.entries(paths).flatMap(([path, { post }]) => [
    [`${path} request`, post.requestBody.content['application/json'].schema] as const,
    [`${path} response`, post.responses['200'].content['application/json'].schema] as const,
])

test.each(schemas)('The gateway accepts the schema of %s', (_name, schema) => {
    const used = { nodes: 0, bytes: 0, patterns: 0 }
    expect(() => expand(schema, used)).not.toThrow()
    expect(used.nodes).toBeLessThanOrEqual(budget.nodes)
    expect(used.bytes).toBeLessThanOrEqual(budget.bytes)
    expect(used.patterns).toBeLessThanOrEqual(budget.patterns)
})

test('The pattern budget is tight enough to notice: the history request is the largest', () => {
    const used = { nodes: 0, bytes: 0, patterns: 0 }
    expand(
        paths['/app/v1/api/get-host-history']?.post.requestBody.content['application/json'].schema,
        used,
    )
    expect(used.patterns).toBe(4)
})

test('Every operation is a POST with its own ID, a permission key and the same handler', () => {
    const ids = Object.entries(paths).map(([path, { post }]) => {
        expect(path).toBe(`/app/v1/api/${post.operationId}`)
        return post.operationId
    })
    expect(ids.toSorted()).toEqual(operationIds.toSorted())
    expect(ids.toSorted()).toEqual([
        'get-host-history',
        'get-host-policy',
        'get-overview',
        'save-host-policy',
    ])
    for (const path of Object.values(openapi.paths)) expect(Object.keys(path)).toEqual(['post'])
})

test('Reads need the read permission and the one write needs the write permission', () => {
    const keys = Object.fromEntries(
        Object.values(paths).map(({ post }) => [
            post.operationId,
            post['x-rentnerproxy-access'].permissionKey,
        ]),
    )
    expect(keys).toEqual({
        'get-overview': 'monitoring-read',
        'get-host-policy': 'monitoring-read',
        'get-host-history': 'monitoring-read',
        'save-host-policy': 'monitoring-write',
    })
    const declared: string[] = app.permissions
    for (const key of Object.values(keys)) expect(declared).toContain(key)
})

test('Operations on one host are scoped to that host by the platform', () => {
    const grants = app.capabilities as { id: string; scope: string }[]
    for (const { post } of Object.values(paths)) {
        const { resource } = post['x-rentnerproxy-access']
        if (post.operationId === 'get-overview') {
            // The overview lists every known host: only the read permission guards it.
            expect(resource).toBeUndefined()
            continue
        }
        expect(resource?.resourceIdField).toBe('hostId')
        expect(grants).toContainEqual(resource?.capability as { id: string; scope: string })
        const request = post.requestBody.content['application/json'].schema as Json
        const target = (openapi.components.schemas as Record<string, Json>)[
            String(request.$ref).replace('#/components/schemas/', '')
        ] as { required: string[]; properties: Json }
        expect(target.required).toContain('hostId')
        expect(target.properties.hostId).toMatchObject({ type: 'string' })
    }
})

test('The manifest declares the provider, the grants and the permissions the app uses', () => {
    expect(app.providers).toEqual(['monitoring'])
    expect(app.capabilities).toEqual([
        { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' },
        { id: 'diagnostics.upstream.probe.v2', scope: 'proxyHosts' },
    ])
    expect(app.permissions).toEqual(['monitoring-read', 'monitoring-write'])
    expect(app.ui.slots).toEqual(['navigation'])
    expect(openapi['x-rentnerproxy-ui'].routes).toContain('overview')
})

test('Every pattern compiles and the schema validator knows every keyword', () => {
    for (const [, schema] of schemas) {
        expect(() => validateJson(schema, {}, document)).not.toThrow()
    }
})

test('The validator checks types, bounds, patterns, enums, shapes and nulls', () => {
    const schema = {
        type: 'object',
        required: ['n'],
        properties: {
            n: { type: 'integer', minimum: 1, maximum: 3 },
            s: { type: 'string', minLength: 2, maxLength: 3, pattern: '^[a-z]+$' },
            e: { enum: ['a', 'b'] },
            z: { type: ['string', 'null'] },
            a: { type: 'array', maxItems: 1, items: { type: 'boolean' } },
            o: { oneOf: [{ type: 'null' }, { type: 'string' }] },
        },
        additionalProperties: false,
    }
    const ok = (value: unknown) => validateJson(schema, value, {}) === undefined
    expect(ok({ n: 2, s: 'ab', e: 'a', z: null, a: [true], o: null })).toBe(true)
    for (const value of [
        {},
        { n: 0 },
        { n: 4 },
        { n: 1.5 },
        { n: '1' },
        { n: 1, s: 'a' },
        { n: 1, s: 'abcd' },
        { n: 1, s: 'A1' },
        { n: 1, e: 'c' },
        { n: 1, z: 1 },
        { n: 1, a: [true, false] },
        { n: 1, a: [1] },
        { n: 1, o: 1 },
        { n: 1, extra: true },
        [],
        null,
    ]) {
        expect(ok(value)).toBe(false)
    }
    expect(() => validateJson({ format: 'uuid' }, 'x', {})).toThrow()
})
