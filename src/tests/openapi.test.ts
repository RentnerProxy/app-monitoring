import { expect, test } from 'bun:test'

import openapi from '../../api/openapi.json'
import app from '../../app.config.json'
import { validateJson } from '../lib/json-schema.ts'
import { OUTCOME_CODES } from '../lib/monitoring/config.ts'
import { operationIds } from '../server/monitoring/operations.ts'

type Json = Record<string, unknown>
interface Operation {
    operationId: string
    'x-rentnerproxy-access': {
        permissionKey: string
        resource?: { capability: { id: string; scope: string }; resourceIdField: string }
        results?: {
            capability: { id: string; scope: string }
            listField: string
            resourceIdField: string
        }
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

test('The OpenAPI version and history outcome codes match the app', () => {
    expect(openapi.info.version).toBe(app.version)
    expect(
        openapi.components.schemas.History.properties.samples.items.properties.code.enum,
    ).toEqual([...OUTCOME_CODES])
})

test('Every operation is a POST with its own ID, a permission key and the same handler', () => {
    const ids = Object.entries(paths).map(([path, { post }]) => {
        expect(path).toBe(`/app/v1/api/${post.operationId}`)
        return post.operationId
    })
    expect(ids.toSorted()).toEqual(operationIds.toSorted())
    expect(ids.toSorted()).toEqual([
        'get-host-cells',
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
        'get-host-cells': 'monitoring-read',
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
        if (post.operationId === 'get-overview' || post.operationId === 'get-host-cells') {
            // Lists: the platform keeps the hosts the user may see.
            expect(resource).toBeUndefined()
            expect(post['x-rentnerproxy-access'].results).toEqual(
                post.operationId === 'get-overview'
                    ? {
                          capability: { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' },
                          listField: 'hosts',
                          resourceIdField: 'hostId',
                      }
                    : {
                          capability: { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' },
                          listField: 'cells',
                          resourceIdField: 'proxyHostId',
                      },
            )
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
        // Opens, updates and resolves the outages of the app's own incident category.
        { id: 'notifications.incidents.manage.v1', scope: 'installation' },
    ])
    expect(app.incidentCategories).toEqual([
        { id: 'host-availability', name: 'Host availability', resource: 'proxyHost' },
    ])
    expect(app.permissions).toEqual(['monitoring-read', 'monitoring-write'])
    // No navigation entry or framed page: the platform's host table holds everything.
    expect(app.ui.slots).toEqual([])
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

// The platform's reading of x-rentnerproxy-access and of a filterable list response, ported from
// core/src/app_manager/ui/package.rs (read_operation, filterable_response). An operation that
// fails here is dropped by the gateway.
const fieldName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u
const accessMembers = new Set(['permissionKey', 'resource', 'results'])

function expanded(schema: unknown): Json {
    if (typeof schema === 'object' && schema !== null && '$ref' in schema) {
        const name = String((schema as Json).$ref).replace('#/components/schemas/', '')
        return expanded((openapi.components.schemas as Json)[name])
    }
    const copy: Json = {}
    for (const [key, value] of Object.entries(schema as Json)) {
        if (key === 'properties') {
            copy[key] = Object.fromEntries(
                Object.entries(value as Json).map(([name, child]) => [name, expanded(child)]),
            )
        } else if (key === 'items') {
            copy[key] = expanded(value)
        } else {
            copy[key] = value
        }
    }
    return copy
}

const composed = (schema: Json) => ['allOf', 'anyOf', 'oneOf'].some((key) => key in schema)

function filterable(schema: unknown, results: { listField: string; resourceIdField: string }) {
    const root = expanded(schema)
    const properties = root.properties as Record<string, Json> | undefined
    if (
        !properties ||
        root.type !== 'object' ||
        composed(root) ||
        root.additionalProperties !== false ||
        Object.keys(properties).some((key) => key !== results.listField && key !== 'nextCursor')
    ) {
        return false
    }
    const cursor = properties.nextCursor
    if (cursor) {
        const type = JSON.stringify(cursor.type)
        const nullable = type === '["string","null"]' || type === '["null","string"]'
        if (composed(cursor) || !(cursor.type === 'string' || nullable)) return false
    }
    const list = properties[results.listField]
    const item = list?.items as Json | undefined
    return (
        list?.type === 'array' &&
        !composed(list) &&
        item?.type === 'object' &&
        !composed(item) &&
        Array.isArray(item.required) &&
        item.required.includes(results.resourceIdField) &&
        (item.properties as Record<string, Json>)[results.resourceIdField]?.type === 'string'
    )
}

test.each(Object.values(paths).map(({ post }) => [post.operationId, post] as const))(
    'The gateway reads the access declaration of %s',
    (_id, post) => {
        const access = post['x-rentnerproxy-access']
        expect(Object.keys(access).every((key) => accessMembers.has(key))).toBe(true)
        const grants = app.capabilities as { id: string; scope: string }[]
        for (const member of [access.resource, access.results]) {
            if (!member) continue
            expect(fieldName.test(member.resourceIdField)).toBe(true)
            expect(grants).toContainEqual(member.capability)
        }
        if (access.results) {
            expect(fieldName.test(access.results.listField)).toBe(true)
            const schema = post.responses['200'].content['application/json'].schema
            expect(filterable(schema, access.results)).toBe(true)
        }
    },
)

test('The overview and the host cells filter a list, and answer the list alone', () => {
    const filtered = Object.values(paths)
        .filter(({ post }) => post['x-rentnerproxy-access'].results)
        .map(({ post }) => post.operationId)
    expect(filtered).toEqual(['get-overview', 'get-host-cells'])
    const cells = expanded((openapi.components.schemas as Json).HostCells) as {
        properties: Json
    }
    expect(Object.keys(cells.properties)).toEqual(['cells'])
    const schema = expanded((openapi.components.schemas as Json).Overview) as {
        properties: Json
    }
    expect(Object.keys(schema.properties).toSorted()).toEqual(['hosts', 'nextCursor'])
    expect(schema.properties.nextCursor).toMatchObject({ type: ['string', 'null'] })
})

test('The platform rules refuse what would make it drop the operation', () => {
    const results = { listField: 'hosts', resourceIdField: 'hostId' }
    const item = {
        type: 'object',
        required: ['hostId'],
        properties: { hostId: { type: 'string' } },
    }
    const good = {
        type: 'object',
        additionalProperties: false,
        properties: {
            hosts: { type: 'array', items: item },
            nextCursor: { type: ['string', 'null'] },
        },
    }
    expect(filterable(good, results)).toBe(true)
    const broken: Json[] = [
        { ...good, additionalProperties: true },
        { ...good, additionalProperties: undefined },
        { ...good, properties: { ...good.properties, totals: { type: 'object' } } },
        { ...good, oneOf: [{ type: 'object' }] },
        { ...good, properties: { ...good.properties, nextCursor: { type: 'integer' } } },
        {
            ...good,
            properties: { ...good.properties, nextCursor: { type: ['string', 'integer'] } },
        },
        { ...good, properties: { hosts: { type: 'array', items: { ...item, required: [] } } } },
        {
            ...good,
            properties: {
                hosts: {
                    type: 'array',
                    items: { ...item, properties: { hostId: { type: 'integer' } } },
                },
            },
        },
        { ...good, properties: { hosts: { type: 'object', items: item } } },
        { ...good, properties: { nextCursor: { type: 'string' } } },
    ]
    for (const schema of broken) expect(filterable(schema, results)).toBe(false)
})
