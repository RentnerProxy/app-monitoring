import {
    Alert,
    Badge,
    DescriptionItem,
    DescriptionList,
    Form,
    Grid,
    NumberField,
    Select,
    Stack,
    Text,
    TextField,
    Toggle,
} from '@rentnerproxy/app-ui/react'

import { useMonitoringContext } from '../../../Hooks/useMonitoringContext.ts'
import type { HostDialogSectionProps } from '../Types/host-dialog.types.ts'

/** The form of the settings tab, which the footer's actions save and discard. */
export const settingsFormId = 'monitoring-settings'

/**
 * The policy of the host. Users who may change it get the form, whose draft the platform holds and
 * keeps through tab changes; everyone else sees the stored values.
 */
export default function SettingsTab({ state, handler }: HostDialogSectionProps) {
    const { t } = useMonitoringContext()
    const { form, policy } = state
    const noDomains = form.eligibleDomains.length === 0
    const notices = (
        <>
            {!policy ? (
                <Text tone="muted" size="sm">
                    {t('hostMonitoring.noPolicy')}
                </Text>
            ) : null}
            {noDomains ? <Alert tone="negative">{t('hostMonitoring.noDomains')}</Alert> : null}
            {policy?.availability === 'domain_removed' ? (
                <Alert tone="warning">{t('hostMonitoring.domainRemoved')}</Alert>
            ) : null}
        </>
    )

    if (!state.canWrite) {
        return (
            <Stack gap="md">
                {notices}
                <Text tone="muted" size="sm">
                    {t('monitoring.readOnly')}
                </Text>
                {policy ? (
                    <DescriptionList columns={2}>
                        <DescriptionItem label={t('hostMonitoring.enabled')}>
                            <Badge
                                tone={policy.settings.enabled ? 'positive' : 'paused'}
                                label={t(
                                    policy.settings.enabled
                                        ? 'monitoring.enabledOn'
                                        : 'monitoring.enabledOff',
                                )}
                                icon="auto"
                            />
                        </DescriptionItem>
                        {form.numericFields.map(({ name }) => (
                            <DescriptionItem key={name} label={t(`hostMonitoring.${name}`)} mono>
                                {String(policy.settings[name])}
                            </DescriptionItem>
                        ))}
                        <DescriptionItem label={t('hostMonitoring.domain')} mono>
                            {policy.settings.domain}
                        </DescriptionItem>
                    </DescriptionList>
                ) : null}
            </Stack>
        )
    }

    const error = (name: string) => {
        const message = form.errors[name]
        return message ? { error: message } : {}
    }
    return (
        <Stack gap="md">
            {notices}
            <Form
                id={settingsFormId}
                values={form.values}
                version={form.version}
                pending={form.pending}
                conflict={form.conflict}
                onChange={handler.handleFormChange}
                // Save belongs to this tab; on the overview the footer only discards and closes.
                {...(state.tab === 'settings' && { onSubmit: handler.handleSubmit })}
            >
                <Stack gap="md">
                    <Toggle
                        name="enabled"
                        label={t('hostMonitoring.enabled')}
                        disabled={noDomains}
                    />
                    {form.useDomainTextField ? (
                        <TextField
                            name="domain"
                            label={t('hostMonitoring.domain')}
                            required
                            maxLength={253}
                            {...error('domain')}
                        />
                    ) : (
                        <Select
                            name="domain"
                            label={t('hostMonitoring.domain')}
                            required
                            options={form.domainOptions.map((domain) => ({
                                value: domain,
                                label: domain,
                            }))}
                            {...error('domain')}
                        />
                    )}
                    <Grid columns={2}>
                        {form.numericFields.map(({ name, min, max }) => (
                            <NumberField
                                key={name}
                                name={name}
                                label={t(`hostMonitoring.${name}`)}
                                required
                                min={min}
                                max={max}
                                step={1}
                                {...(name === 'expectedStatus' && {
                                    help: t('hostMonitoring.expectedStatusHint'),
                                })}
                                {...error(name)}
                            />
                        ))}
                    </Grid>
                </Stack>
            </Form>
        </Stack>
    )
}
