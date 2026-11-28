import type { ButtonHTMLAttributes } from 'react'

import type { Availability } from '@/lib/monitoring/types.ts'

export interface AvailabilityBadgeProps {
    readonly availability: Availability
}

/** A plain button: the sandbox of the app document blocks form submission. */
export interface ActionButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
    readonly variant?: 'primary' | 'secondary' | 'quiet'
}
