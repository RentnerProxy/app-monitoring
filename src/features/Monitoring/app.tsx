import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'

import Monitoring from './index.tsx'

// Each query decides its own retries and refresh; a failed read must not hide behind a retry.
const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } },
})

const container = document.getElementById('root')
if (!container) throw new Error('Monitoring mount is missing')
createRoot(container).render(
    <QueryClientProvider client={queryClient}>
        <Monitoring />
    </QueryClientProvider>,
)
