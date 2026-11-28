import { useEffect, useState } from 'react'

/**
 * The tooltips of the check strip follow hover and focus. Escape hides the open one without
 * moving focus or the pointer; the next hover or focus on a check shows tooltips again
 * (WCAG 1.4.13, content on hover or focus).
 */
export function useCheckStripLogic() {
    const [dismissed, setDismissed] = useState(false)

    useEffect(() => {
        const dismiss = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setDismissed(true)
        }
        window.addEventListener('keydown', dismiss)
        return () => window.removeEventListener('keydown', dismiss)
    }, [])

    return {
        state: { dismissed },
        handler: { handleReveal: () => setDismissed(false) },
    }
}
