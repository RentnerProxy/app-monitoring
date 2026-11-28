# RentnerProxy Monitoring

Official RentnerProxy app that watches the availability of proxy host upstreams, records outages and shows each host's state in the Proxy Hosts table. The app ID is `rentnerproxy.monitoring`. It is built on [app-template](https://github.com/RentnerProxy/app-template) and the [App SDK](https://www.npmjs.com/package/@rentnerproxy/app-contracts) contract 1.2.0.

## What it does

- Lists the proxy hosts of its grant (`proxy.hosts.read.v1`) and probes the upstream of each host that has a policy (`diagnostics.upstream.probe.v2`). Monitoring is opt in per host and has the defaults and bounds of the built-in monitoring: every 60 s, 3 s timeout, expected status 200, 3 failures to open an outage, 2 successes to end it, 7 days, 1,440 samples and 100 outages kept.
- One scheduler per process batches due checks into at most 32 probes per request, pauses with jitter when the platform is busy, limits the probe budget or is unavailable, lists the hosts again when one was removed, disabled or lost its domain, and stops all work when a newer generation replaced the process.
- Classifies each probe result exactly like built-in monitoring (see `src/lib/monitoring/classify.ts`, tested against the SDK's upstream probe fixtures) and advances the state with the same thresholds (`src/lib/monitoring/state.ts`).
- Serves the `monitoring` provider, which reports one sample per monitored host with its state (`healthy`, `unhealthy`, `unknown` or `stale`) and latency, and four operations for the overview, a host policy and a host's samples and outages (`api/openapi.json`).

## Data

`migrations/0001-monitoring.sql` creates `host_check_policies`, `host_check_observations` and `host_check_incidents` with the columns and value ranges of the built-in tables, so that the legacy handoff export `rentnerproxy.monitoring` version 1 maps column by column. The app adds only its own columns: the lease of a running check, the probe revision it observed and a mark for imported outages. `proxy_hosts` caches the last listing, and `app_state` holds `engine.frozen`, which pauses the engine while an import writes the tables.

## Run locally

Use AMD64 or ARM64 Linux, Bun **1.4.4**, GNU tar and `zstd`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run dev
bun run check
bun run test
bun run build
```

`bun run dev` starts the real backend behind a local Platform stub that lists three sample hosts and answers probes, and hosts the UI in an isolated iframe. Set `APP_DEV_DATABASE_URL` to the superuser URL of a disposable PostgreSQL 18 to give the app its database; without one the app is ready but answers its operations with 503. `bun run test` runs the database and runtime tests when `APP_TEST_DATABASE_URL` points to such a server.

`bun run build` writes a `.tar.zst` development archive under `dist/`.
