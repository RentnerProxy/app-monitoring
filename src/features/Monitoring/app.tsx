import { ToastProvider } from '@rentnerkev/toasts'
import { createRoot } from 'react-dom/client'

import { useOverview } from './Hooks/useOverview.ts'

function Monitoring() {
    const { language, labels, ready, hosts, totals, loading, failed } = useOverview()
    const time = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'medium' })
    return (
        <main>
            <h1>{labels.title}</h1>
            {totals ? <p className="summary">{labels.summary(totals)}</p> : null}
            <output aria-live="polite">
                {!ready
                    ? labels.waiting
                    : loading
                      ? labels.loading
                      : failed
                        ? labels.loadError
                        : ''}
            </output>
            {hosts.length > 0 ? (
                <table>
                    <caption className="sr-only">{labels.title}</caption>
                    <thead>
                        <tr>
                            <th scope="col">{labels.host}</th>
                            <th scope="col">{labels.state}</th>
                            <th scope="col">{labels.latency}</th>
                            <th scope="col">{labels.checked}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {hosts.map((host) => (
                            <tr key={host.hostId}>
                                <th scope="row">{host.hostname}</th>
                                <td>
                                    <span className="state" data-state={host.availability}>
                                        {labels.availability[host.availability]}
                                    </span>
                                </td>
                                <td>
                                    {host.lastHttpStatus !== null && host.lastDurationMs !== null
                                        ? `${host.lastDurationMs} ms`
                                        : '–'}
                                </td>
                                <td>
                                    {host.lastCheckedAt
                                        ? time.format(new Date(host.lastCheckedAt))
                                        : labels.never}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : ready && !loading && !failed ? (
                <p>{labels.empty}</p>
            ) : null}
            <ToastProvider locale={language} position="bottom-right">
                {null}
            </ToastProvider>
        </main>
    )
}

const container = document.getElementById('root')
if (!container) throw new Error('Monitoring mount is missing')
createRoot(container).render(<Monitoring />)
