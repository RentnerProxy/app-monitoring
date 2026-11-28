-- Data version 3. An open outage is asserted again from time to time, because the platform keeps
-- no incident while it pauses notifications. Each assertion again needs a key of its own: the
-- platform replays the answer stored under a key it knows, so the first key could never recreate an
-- incident the platform dropped. The count of accepted assertions again is part of that key and
-- survives a restart, so a repeated request after a crash reuses the key it had.

ALTER TABLE app.incident_outbox
    ADD COLUMN reassertions integer NOT NULL DEFAULT 0 CHECK (reassertions >= 0);
