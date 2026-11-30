import { mountAppUi } from '@rentnerproxy/app-ui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import Monitoring from './index.tsx'

// Each query decides its own retries and refresh; a failed read must not hide behind a retry.
const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
})

// The platform keeps this frame hidden and draws the UI kit tree with its own components.
const container = document.getElementById('root')
if (!container) throw new Error('Monitoring mount is missing')
mountAppUi(
    <QueryClientProvider client={queryClient}>
        <Monitoring />
    </QueryClientProvider>,
    { container },
)
