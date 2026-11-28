export function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isRecordId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value)
}

export function isGeneration(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
