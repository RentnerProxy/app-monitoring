-- Data version 1. The platform runs this step in one transaction as the schema owner for a new
-- installation (from version 0). The runtime role may then read and change rows of every table in
-- the app schema.
CREATE TABLE app.app_state (
    key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.-]{0,63}$'),
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
