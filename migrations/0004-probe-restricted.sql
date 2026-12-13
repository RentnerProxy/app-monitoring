-- Data version 4. A policy exclusion is stored as an unknown observation.

ALTER TABLE app.host_check_policies
    DROP CONSTRAINT host_check_policies_last_code_check,
    ADD CONSTRAINT host_check_policies_last_code_check CHECK (
        last_code IS NULL OR last_code IN (
            'expected_status', 'unexpected_status', 'upstream_unreachable', 'upstream_timeout',
            'upstream_dns_failed', 'tls_failed', 'configuration_stale', 'configuration_changed',
            'host_not_active', 'runtime_unavailable', 'busy', 'invalid_response', 'probe_restricted'
        )
    );

ALTER TABLE app.host_check_observations
    DROP CONSTRAINT host_check_observations_code_check,
    ADD CONSTRAINT host_check_observations_code_check CHECK (
        code IN (
            'expected_status', 'unexpected_status', 'upstream_unreachable', 'upstream_timeout',
            'upstream_dns_failed', 'tls_failed', 'configuration_stale', 'configuration_changed',
            'host_not_active', 'runtime_unavailable', 'busy', 'invalid_response', 'probe_restricted'
        )
    );
