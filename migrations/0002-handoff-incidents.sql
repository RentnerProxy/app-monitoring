-- Data version 2. The platform runs this step in one transaction as the schema owner, from version 1
-- for an existing installation and after version 1 for a new one.
--
-- incident_outbox is the app's durable assertion of its incidents to platform notifications. A
-- row exists for every outage that was opened, and its `desired` state follows the outage: open
-- while the outage lasts, resolved once it is closed or deleted. The publisher compares it with
-- `delivered`, the last state the platform accepted, and sends the difference through SetIncident
-- under a key derived from the incident ID and the state. The triggers write the row in the
-- transaction that opens or closes the outage, so no outage and no end is ever lost to a crash,
-- and no writer of an outage has to remember the notification.

CREATE TABLE app.incident_outbox (
    -- The incident key at the platform: the ID of the outage, also for a continued built-in one.
    incident_id uuid PRIMARY KEY,
    host_id text NOT NULL CHECK (host_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    failure_code varchar(32) NOT NULL,
    -- An exported open outage that this app continues after the legacy handoff.
    continuation boolean NOT NULL DEFAULT false,
    desired varchar(8) NOT NULL CHECK (desired IN ('open', 'resolved')),
    delivered varchar(8) CHECK (delivered IS NULL OR delivered IN ('open', 'resolved')),
    -- Why the platform will never take the open state: it keeps the continuation with another host
    -- or category, or the host no longer exists. The resolved state is still sent in the first case.
    blocked varchar(16) CHECK (blocked IS NULL OR blocked IN ('conflict', 'host_unavailable')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    -- The last time the platform accepted the open state, to assert a lasting outage again.
    asserted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incident_outbox_pending_idx
    ON app.incident_outbox (next_attempt_at) WHERE delivered IS DISTINCT FROM desired;
CREATE INDEX incident_outbox_settled_idx
    ON app.incident_outbox (updated_at) WHERE delivered IS NOT DISTINCT FROM desired;

CREATE FUNCTION app.incident_opened() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- A closed row is history (an exported closed outage): the built-in monitoring told of it.
    IF NEW.closed_reason IS NULL THEN
        INSERT INTO app.incident_outbox (incident_id, host_id, failure_code, continuation, desired)
        SELECT NEW.id, p.proxy_host_id, NEW.failure_code, NEW.imported, 'open'
        FROM app.host_check_policies p
        WHERE p.id = NEW.policy_id
        ON CONFLICT (incident_id) DO NOTHING;
    END IF;
    RETURN NULL;
END
$$;

-- The outage ended, or its policy and so the outage were deleted: assert the end.
CREATE FUNCTION app.incident_ended() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE app.incident_outbox
    SET desired = 'resolved', attempts = 0, next_attempt_at = now(), updated_at = now()
    WHERE incident_id = OLD.id AND desired = 'open';
    RETURN NULL;
END
$$;

CREATE TRIGGER host_check_incidents_opened
    AFTER INSERT ON app.host_check_incidents
    FOR EACH ROW EXECUTE FUNCTION app.incident_opened();
CREATE TRIGGER host_check_incidents_closed
    AFTER UPDATE OF closed_reason ON app.host_check_incidents
    FOR EACH ROW WHEN (OLD.closed_reason IS NULL AND NEW.closed_reason IS NOT NULL)
    EXECUTE FUNCTION app.incident_ended();
CREATE TRIGGER host_check_incidents_deleted
    AFTER DELETE ON app.host_check_incidents
    FOR EACH ROW WHEN (OLD.closed_reason IS NULL)
    EXECUTE FUNCTION app.incident_ended();

-- Outages that are open now were opened before this version: assert them as well.
INSERT INTO app.incident_outbox (incident_id, host_id, failure_code, continuation, desired)
SELECT i.id, p.proxy_host_id, i.failure_code, i.imported, 'open'
FROM app.host_check_incidents i
JOIN app.host_check_policies p ON p.id = i.policy_id
WHERE i.closed_reason IS NULL
ON CONFLICT (incident_id) DO NOTHING;
