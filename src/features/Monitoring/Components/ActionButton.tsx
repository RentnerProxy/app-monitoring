import type { ActionButtonProps } from '../Types/components.types.ts'

const variants = {
    primary: 'border-accent bg-accent text-surface hover:opacity-90',
    secondary: 'border-line-strong bg-surface text-ink hover:bg-surface-hover',
    quiet: 'border-transparent bg-transparent text-accent hover:bg-surface-hover',
}

export default function ActionButton({
    variant = 'secondary',
    className = '',
    ...props
}: ActionButtonProps) {
    return (
        <button
            type="button"
            className={`inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 ${variants[variant]} ${className}`}
            {...props}
        />
    )
}
