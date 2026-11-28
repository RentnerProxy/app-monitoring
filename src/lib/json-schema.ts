import { isRecord } from './guards.ts'

type Schema = Record<string, unknown> | boolean

/**
 * Check a JSON value against the subset of JSON Schema that the platform gateway accepts in an
 * app's `api/openapi.json`. The app validates every operation input with the same schema the
 * gateway applies, so the document is the single source of the contract. Unsupported keywords
 * are an error rather than silently ignored. Returns the first violation, or undefined.
 */
export function validateJson(
    schema: Schema,
    value: unknown,
    document: unknown,
    path = '',
): string | undefined {
    if (typeof schema === 'boolean') return schema ? undefined : `${path || '/'} is not allowed`
    const at = path || '/'
    if (typeof schema.$ref === 'string') {
        const name = schema.$ref.replace('#/components/schemas/', '')
        const target =
            isRecord(document) && isRecord(document.components)
                ? (document.components.schemas as Record<string, Schema> | undefined)?.[name]
                : undefined
        if (target === undefined) throw new Error(`Unknown schema reference ${schema.$ref}`)
        return validateJson(target, value, document, path)
    }
    for (const key of Object.keys(schema)) {
        if (!supported.has(key)) throw new Error(`Unsupported schema keyword ${key}`)
    }
    const types = schema.type === undefined ? undefined : [schema.type].flat()
    if (types && !types.some((type) => hasType(type, value))) {
        return `${at} must be ${types.join(' or ')}`
    }
    if ('const' in schema && value !== schema.const) return `${at} has an unexpected value`
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        return `${at} is not an allowed value`
    }
    for (const branch of [schema.anyOf, schema.oneOf]) {
        if (!Array.isArray(branch)) continue
        const matches = branch.filter(
            (candidate) => validateJson(candidate as Schema, value, document, path) === undefined,
        ).length
        if (matches === 0 || (branch === schema.oneOf && matches > 1)) {
            return `${at} does not match the allowed shapes`
        }
    }
    if (Array.isArray(schema.allOf)) {
        for (const candidate of schema.allOf) {
            const error = validateJson(candidate as Schema, value, document, path)
            if (error) return error
        }
    }
    if (typeof value === 'number') {
        if (typeof schema.minimum === 'number' && value < schema.minimum)
            return `${at} is too small`
        if (typeof schema.maximum === 'number' && value > schema.maximum)
            return `${at} is too large`
    }
    if (typeof value === 'string') {
        const length = [...value].length
        if (typeof schema.minLength === 'number' && length < schema.minLength) {
            return `${at} is too short`
        }
        if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
            return `${at} is too long`
        }
        if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
            return `${at} has an invalid format`
        }
    }
    if (Array.isArray(value)) {
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
            return `${at} has too few items`
        }
        if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
            return `${at} has too many items`
        }
        if (schema.items !== undefined) {
            for (const [index, item] of value.entries()) {
                const error = validateJson(
                    schema.items as Schema,
                    item,
                    document,
                    `${path}/${index}`,
                )
                if (error) return error
            }
        }
    }
    if (isRecord(value)) {
        const properties = isRecord(schema.properties) ? schema.properties : {}
        if (Array.isArray(schema.required)) {
            for (const name of schema.required) {
                if (!Object.hasOwn(value, String(name))) return `${at} requires ${String(name)}`
            }
        }
        for (const [name, member] of Object.entries(value)) {
            const child = `${path}/${name}`
            if (Object.hasOwn(properties, name)) {
                const error = validateJson(properties[name] as Schema, member, document, child)
                if (error) return error
            } else if (schema.additionalProperties === false) {
                return `${child} is not allowed`
            } else if (
                isRecord(schema.additionalProperties) ||
                typeof schema.additionalProperties === 'boolean'
            ) {
                const error = validateJson(
                    schema.additionalProperties as Schema,
                    member,
                    document,
                    child,
                )
                if (error) return error
            }
        }
    }
    return undefined
}

const supported = new Set([
    'type',
    'const',
    'enum',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'allOf',
    'anyOf',
    'oneOf',
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'pattern',
    'minItems',
    'maxItems',
    'title',
    'description',
    'default',
    'example',
    'examples',
    'deprecated',
])

function hasType(type: unknown, value: unknown) {
    switch (type) {
        case 'null':
            return value === null
        case 'boolean':
            return typeof value === 'boolean'
        case 'string':
            return typeof value === 'string'
        case 'number':
            return typeof value === 'number' && Number.isFinite(value)
        case 'integer':
            return typeof value === 'number' && Number.isInteger(value)
        case 'array':
            return Array.isArray(value)
        case 'object':
            return isRecord(value)
        default:
            return false
    }
}
