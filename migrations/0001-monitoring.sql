-- Data version 1. The platform runs this step in one transaction as the schema owner for a new
-- installation (from version 0). The runtime role may then read and change rows of every table in
-- the app schema.
--
-- host_check_policies, host_check_observations and host_check_incidents keep the columns, value
-- ranges and meaning of the built-in tables of the same names, so that the legacy handoff export
-- `rentnerproxy.monitoring` version 1 maps column by column: policies, observations and incidents
-- keep their IDs, versions and timestamps. Platform-internal values stay out of the export: the
-- lease columns, the probe revision (the app's configuration proof) and the user who saved a policy.

-- The proxy hosts of the last listing within the grant. A policy refers to a host by the ID the
-- listing uses, which is the platform's host ID for hosts the app does not own.
CREATE TABLE app.proxy_hosts (
    host_id text PRIMARY KEY CHECK (host_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    hostname text NOT NULL,
    enabled boolean NOT NULL,
    domains jsonb NOT NULL CHECK (jsonb_typeof(domains) = 'array'),
    revision text NOT NULL,
    probe_revision text CHECK (probe_revision ~ '^[a-f0-9]{64}$'),
    -- The last listing that contained the host.
    listed_at timestamptz NOT NULL DEFAULT now(),
    -- Set by the first complete listing without the host, cleared when it returns.
    missing_since timestamptz
);

CREATE TABLE app.host_check_policies (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    proxy_host_id text NOT NULL CHECK (proxy_host_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    domain varchar(253) NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    version uuid NOT NULL DEFAULT uuidv7(),
    -- The probe revision the last accepted check observed. Null until the first check; a later
    -- change resets the state like a changed configuration does in built-in monitoring.
    probe_revision text CHECK (probe_revision ~ '^[a-f0-9]{64}$'),
    interval_seconds integer NOT NULL DEFAULT 60,
    timeout_ms integer NOT NULL DEFAULT 3000,
    expected_status integer NOT NULL DEFAULT 200,
    failure_threshold integer NOT NULL DEFAULT 3,
    recovery_threshold integer NOT NULL DEFAULT 2,
    retention_days integer NOT NULL DEFAULT 7,
    sample_limit integer NOT NULL DEFAULT 1440,
    incident_limit integer NOT NULL DEFAULT 100,
    state varchar(10) NOT NULL DEFAULT 'unknown',
    failure_count integer NOT NULL DEFAULT 0,
    recovery_count integer NOT NULL DEFAULT 0,
    failure_started_at timestamptz,
    recovery_started_at timestamptz,
    next_check_at timestamptz NOT NULL DEFAULT now(),
    last_checked_at timestamptz,
    last_outcome varchar(10),
    last_code varchar(32),
    last_duration_ms integer,
    last_http_status integer,
    lease_token uuid,
    lease_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT host_check_policies_domain_check CHECK (
        domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'
        AND domain !~ '^[0-9.]+$'
    ),
    CONSTRAINT host_check_policies_interval_check CHECK (interval_seconds BETWEEN 30 AND 86400),
    -- The operations accept at most the 8 s probe deadline; an import may carry up to 10 s.
    CONSTRAINT host_check_policies_timeout_check CHECK (timeout_ms BETWEEN 1000 AND 10000),
    CONSTRAINT host_check_policies_status_check CHECK (expected_status BETWEEN 100 AND 599),
    CONSTRAINT host_check_policies_thresholds_check CHECK (
        failure_threshold BETWEEN 1 AND 20 AND recovery_threshold BETWEEN 1 AND 20
    ),
    CONSTRAINT host_check_policies_retention_check CHECK (
        retention_days BETWEEN 1 AND 30
        AND sample_limit BETWEEN 10 AND 10000
        AND incident_limit BETWEEN 1 AND 1000
    ),
    CONSTRAINT host_check_policies_state_check CHECK (state IN ('unknown', 'healthy', 'unhealthy')),
    CONSTRAINT host_check_policies_streaks_check CHECK (
        failure_count BETWEEN 0 AND failure_threshold
        AND recovery_count BETWEEN 0 AND recovery_threshold
        AND (failure_count = 0) = (failure_started_at IS NULL)
        AND (recovery_count = 0) = (recovery_started_at IS NULL)
    ),
    CONSTRAINT host_check_policies_lease_check CHECK (
        (lease_token IS NULL) = (lease_expires_at IS NULL)
    ),
    CONSTRAINT host_check_policies_last_outcome_check CHECK (
        last_outcome IS NULL OR last_outcome IN ('unknown', 'healthy', 'unhealthy')
    ),
    CONSTRAINT host_check_policies_last_duration_check CHECK (
        last_duration_ms IS NULL OR last_duration_ms BETWEEN 0 AND 12000
    ),
    CONSTRAINT host_check_policies_last_http_status_check CHECK (
        last_http_status IS NULL OR last_http_status BETWEEN 100 AND 599
    ),
    CONSTRAINT host_check_policies_last_code_check CHECK (
        last_code IS NULL OR last_code IN (
            'expected_status', 'unexpected_status', 'upstream_unreachable', 'upstream_timeout',
            'upstream_dns_failed', 'tls_failed', 'configuration_stale', 'configuration_changed',
            'host_not_active', 'runtime_unavailable', 'busy', 'invalid_response'
        )
    )
);
CREATE UNIQUE INDEX host_check_policies_host_unique ON app.host_check_policies (proxy_host_id);
CREATE INDEX host_check_policies_due_idx ON app.host_check_policies (next_check_at) WHERE enabled;

-- One row per check: the sample with its latency (duration_ms) and status code.
CREATE TABLE app.host_check_observations (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    policy_id uuid NOT NULL REFERENCES app.host_check_policies (id) ON DELETE CASCADE,
    policy_version uuid NOT NULL,
    checked_at timestamptz NOT NULL DEFAULT now(),
    status varchar(10) NOT NULL,
    code varchar(32) NOT NULL,
    duration_ms integer,
    http_status integer,
    CONSTRAINT host_check_observations_status_check CHECK (status IN ('unknown', 'healthy', 'unhealthy')),
    CONSTRAINT host_check_observations_code_check CHECK (
        code IN (
            'expected_status', 'unexpected_status', 'upstream_unreachable', 'upstream_timeout',
            'upstream_dns_failed', 'tls_failed', 'configuration_stale', 'configuration_changed',
            'host_not_active', 'runtime_unavailable', 'busy', 'invalid_response'
        )
    ),
    CONSTRAINT host_check_observations_duration_check CHECK (
        duration_ms IS NULL OR duration_ms BETWEEN 0 AND 12000
    ),
    CONSTRAINT host_check_observations_http_status_check CHECK (
        http_status IS NULL OR http_status BETWEEN 100 AND 599
    )
);
CREATE INDEX host_check_observations_policy_time_idx
    ON app.host_check_observations (policy_id, checked_at, id);
CREATE INDEX host_check_observations_time_idx ON app.host_check_observations (checked_at, id);

-- One row per outage. An open outage has a null closed_reason; at most one is open per policy.
-- `imported` marks rows of the legacy handoff import: the exported open ones are continued.
CREATE TABLE app.host_check_incidents (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    policy_id uuid NOT NULL REFERENCES app.host_check_policies (id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL,
    detected_at timestamptz NOT NULL,
    recovery_started_at timestamptz,
    recovered_at timestamptz,
    failure_code varchar(32) NOT NULL,
    recovery_code varchar(32),
    closed_reason varchar(24),
    closed_at timestamptz,
    imported boolean NOT NULL DEFAULT false,
    CONSTRAINT host_check_incidents_closed_reason_check CHECK (
        closed_reason IS NULL OR closed_reason IN ('recovered', 'policy_changed', 'monitoring_disabled')
    ),
    CONSTRAINT host_check_incidents_closed_at_check CHECK (
        (closed_reason IS NULL) = (closed_at IS NULL)
        AND (closed_at IS NULL OR closed_at >= detected_at)
    ),
    CONSTRAINT host_check_incidents_dates_check CHECK (
        detected_at >= started_at
        AND (recovery_started_at IS NULL OR recovery_started_at >= started_at)
        AND (recovered_at IS NULL OR recovered_at >= detected_at)
    ),
    CONSTRAINT host_check_incidents_recovery_check CHECK (
        (closed_reason IS NOT DISTINCT FROM 'recovered'
            AND recovery_started_at IS NOT NULL AND recovered_at IS NOT NULL
            AND recovery_code IS NOT NULL)
        OR (closed_reason IS DISTINCT FROM 'recovered'
            AND recovered_at IS NULL AND recovery_code IS NULL)
    ),
    CONSTRAINT host_check_incidents_failure_code_check CHECK (
        failure_code IN (
            'unexpected_status', 'upstream_unreachable', 'upstream_timeout',
            'upstream_dns_failed', 'tls_failed'
        )
    ),
    CONSTRAINT host_check_incidents_recovery_code_check CHECK (
        recovery_code IS NULL OR recovery_code = 'expected_status'
    )
);
CREATE UNIQUE INDEX host_check_incidents_one_open_unique
    ON app.host_check_incidents (policy_id) WHERE closed_reason IS NULL;
CREATE INDEX host_check_incidents_policy_time_idx
    ON app.host_check_incidents (policy_id, started_at, id);
CREATE INDEX host_check_incidents_closed_time_idx
    ON app.host_check_incidents (closed_at, id) WHERE closed_at IS NOT NULL;

-- Engine state that is not per host. engine.frozen holds the scheduler back while the legacy
-- handoff imports its rows: no check is claimed and no result is recorded until it is cleared.
CREATE TABLE app.app_state (
    key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.-]{0,63}$'),
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
