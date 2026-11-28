import { ToastProvider } from '@rentnerkev/toasts'
import { createRoot } from 'react-dom/client'

import { useBridgeContext } from './Hooks/useBridgeContext.ts'

function Monitoring() {
    const { language, ready } = useBridgeContext()
    return (
        <main>
            <h1>Monitoring</h1>
            <p aria-live="polite">
                {ready ? '' : language === 'de' ? 'Warte auf die App…' : 'Waiting for the app…'}
            </p>
            <ToastProvider locale={language} position="bottom-right">
                {null}
            </ToastProvider>
        </main>
    )
}

const container = document.getElementById('root')
if (!container) throw new Error('Monitoring mount is missing')
createRoot(container).render(<Monitoring />)
