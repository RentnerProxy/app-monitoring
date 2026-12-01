/** Match the Platform's app UI request limit, in UTF-8 bytes. */
export const maxJsonSize = 1_048_576

/** A JSON document is larger than allowed. Reading it again cannot succeed. */
export class JsonSizeError extends Error {
    constructor() {
        super('JSON exceeds the size limit')
        this.name = 'JsonSizeError'
    }
}

/** Read a body up to `limit` bytes. Only the transport can fail here, besides the size limit. */
export async function readBytes(
    stream: ReadableStream<Uint8Array>,
    limit = maxJsonSize,
): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of stream) {
        size += chunk.byteLength
        if (size > limit) throw new JsonSizeError()
        chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
}

export function parseJsonBytes(bytes: Uint8Array): unknown {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const value: unknown = JSON.parse(text)
    rejectDuplicateKeys(text)
    return value
}

/** Native parsing checks syntax first. Scan the source for keys before returning its value. */
function rejectDuplicateKeys(text: string) {
    const containers: (Set<string> | undefined)[] = []
    const tokens = /["{}[\]]/gu
    for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
        switch (token[0]) {
            case '{':
            case '[':
                containers.push(undefined)
                break
            case '}':
            case ']':
                containers.pop()
                break
            case '"': {
                let end = tokens.lastIndex
                while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1
                tokens.lastIndex = end + 1
                let next = end + 1
                while (/\s/u.test(text.charAt(next))) next += 1
                if (text[next] !== ':') break
                const depth = containers.length - 1
                const keys = (containers[depth] ??= new Set<string>())
                const key: string = JSON.parse(text.slice(token.index, end + 1))
                if (keys.has(key)) throw new SyntaxError('Duplicate JSON object key')
                keys.add(key)
                break
            }
        }
    }
}

export async function readJson(
    stream: ReadableStream<Uint8Array>,
    limit = maxJsonSize,
): Promise<unknown> {
    return parseJsonBytes(await readBytes(stream, limit))
}

export function hasJsonContentType(headers: Headers): boolean {
    const [mediaType] = headers.get('Content-Type')?.split(';', 1) ?? []
    return mediaType?.trim().toLowerCase() === 'application/json'
}
