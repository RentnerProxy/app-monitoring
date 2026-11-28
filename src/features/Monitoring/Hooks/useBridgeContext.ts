import { useEffect, useRef, useState } from 'react'

import { connectBridge, sessionKey, type Context } from '@/lib/bridge/bridge.ts'
import { resolveLanguage } from '@/lib/Language/translate.ts'

/** Connect to the host, follow its theme, language and route, and keep the session key current. */
export function useBridgeContext() {
    const bridge = useRef<ReturnType<typeof connectBridge> | null>(null)
    const [context, setContext] = useState<Context>()

    useEffect(() => {
        const channel = connectBridge(setContext)
        bridge.current = channel
        return () => {
            bridge.current = null
            channel.close()
        }
    }, [])

    const language = resolveLanguage(context?.locale)

    useEffect(() => {
        // The language of the rendered copy, not the host locale, which only formats values.
        document.documentElement.lang = language
        document.documentElement.dataset.theme = context?.theme ?? 'light'
    }, [language, context?.theme])

    return {
        bridge,
        context,
        session: context ? sessionKey(context) : undefined,
        ready: context?.ready ?? false,
        language,
    }
}
