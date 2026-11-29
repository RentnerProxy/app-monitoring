# RentnerProxy Monitoring

Official RentnerProxy app that watches the availability of proxy host upstreams, records outages and shows each host's state in the Proxy Hosts table. The app ID is `rentnerproxy.monitoring`. It is built on [app-template](https://github.com/RentnerProxy/app-template) and the [App SDK](https://www.npmjs.com/package/@rentnerproxy/app-contracts) contract 1.5.0.

## What it does

- Lists the proxy hosts of its grant (`proxy.hosts.read.v1`) and probes the upstream of each host that has a policy (`diagnostics.upstream.probe.v2`). Monitoring is opt in per host and has the defaults and bounds of the built-in monitoring: every 60 s, 3 s timeout, expected status 200, 3 failures to open an outage, 2 successes to end it, 7 days, 1,440 samples and 100 outages kept.
- One scheduler per process batches due checks into at most 32 probes per request, pauses with jitter when the platform is busy, limits the probe budget or is unavailable, lists the hosts again when one was removed, disabled or lost its domain, and stops all work when a newer generation replaced the process.
- Classifies each probe result exactly like built-in monitoring (see `src/lib/monitoring/classify.ts`, tested against the SDK's upstream probe fixtures) and advances the state with the same thresholds (`src/lib/monitoring/state.ts`).
- Serves the `monitoring` provider, which reports one sample per monitored host with its state (`healthy`, `unhealthy`, `unknown` or `stale`) and latency, and four operations for the overview, a host policy and a host's samples and outages (`api/openapi.json`).
- Every app operation carries an `Idempotency-Key`, and the platform may deliver the same request again, for example after a lost response. `save-host-policy` is safe to repeat: saving the settings that are already stored changes nothing, and any other change needs the current `expectedVersion`. An operation whose repeat would change state again, such as one that appends, counts or sends something, must store each key with its result in the same transaction as the change and answer a repeat with the stored result.
- Brings the views and actions of built-in monitoring to its UI, in the eight platform languages and with the platform's wording.

## UI

The UI declares two slots. The `navigation` page lists the hosts the user may see (refreshed every 30 s) and opens a host in place. The `proxyHostTab` slot shows the host whose ID the platform passes in the document fragment; an ID that does not match the `HostSelector` pattern never reaches an operation. A host shows its current state and two tabs, refreshed every 15 s:

- **Overview**: status and period filters sent to the server, a response duration chart, a strip of the last 40 checks, the outages, and a checks table with search, column filters and sorting. History loads in pages of 100, at most 300.
- **Settings**: the policy form with optimistic concurrency on its version. A save that the platform answers with 409 after another change keeps the draft and waits for a discard. Stored or imported policies may hold a timeout up to 10,000 ms, but a save accepts at most 8,000 ms, so the form asks to lower it.

The UI shows what the user's permission keys allow, which UI bridge 1.2.0 sends in the `context` message. Without `monitoring-read` it shows that the user may not view monitoring and reads nothing; without `monitoring-write` it shows the settings read-only, with no form and no Save. When the keys change while a host is open, the view follows them; a draft that loses write access is discarded with a notice. The keys only choose what to show: the platform still checks every call. A save refused with 403 still turns the session read-only, and a refused read stops polling.

## Data

`migrations/0001-monitoring.sql` creates `host_check_policies`, `host_check_observations` and `host_check_incidents` with the columns and value ranges of the built-in tables, so that the legacy handoff export `rentnerproxy.monitoring` version 1 maps column by column. The app adds only its own columns: the lease of a running check, the probe revision it observed and a mark for imported outages. `proxy_hosts` caches the last listing, and `app_state` holds `engine.frozen`, which pauses the engine while an import writes the tables.

`migrations/0002-handoff-incidents.sql` adds `incident_outbox`: what each outage owes platform notifications, written by triggers in the transaction that opens, ends or deletes the outage.

## Protocol version

The manifest requires `platformApi` and `appProtocol` `>=1.1.0 <2.0.0`, because the app uses the handoff abort and availability of protocol 1.1.0 and the filtered list results of `get-overview`, and `uiBridge` `>=1.2.0 <2.0.0`, because the UI reads the user's permission keys from the bridge context. A platform below these versions refuses to install it. The platform tells each app the lower bound of its manifest ranges, so the app runs with platform API and app protocol 1.1.0 and UI bridge 1.2.0: it derives that with `negotiateVersions` from the package, accepts exactly those versions in the bootstrap and reports exactly the negotiated `appProtocol` at readiness. The provider API (`1.0.0`) and the UI bridge messages (`1.0.0`) keep their own wire versions.

## Legacy handoff and incidents

Built-in monitoring runs in the platform until the app owns it, so the engine stays frozen from the first start. The app inspects the handoff, begins it, reads every part of the `rentnerproxy.monitoring` version 1 export, validates it (format, column order, part order, types, bounds and the counts of the end part) and imports policies, observations and incidents 1:1 in one database transaction. Only then does it commit at the platform, record the ownership and thaw the engine. A crash at any point resumes without duplicating a row.

The handoff status tells whether the platform offers a source (`offered`), so the app does not poll begin. A fresh installation without built-in policies gets the empty export, which is imported, committed and thaws the engine. While the platform offers no source, the app begins nothing and the engine stays frozen; what happens once the platform no longer ships built-in monitoring is decided in a later phase.

An export the app cannot use is refused: it imports nothing and is never committed. The app records the refusal with the digest, then calls `abortLegacyHandoff` with that digest and a reason (`invalidExport` for a format or constraint violation, `unsupportedFormat` for an unknown format or version, `importFailed` for a storage failure that no retry fixes). The detail names positions and columns, never values, in one line of at most 500 characters. The abort uses one key per digest and repeats from the record after a failure or restart; a committed handoff (`handoffCommitted`) is finished locally only if this app imported that export, and another digest (`conflict`) makes the app inspect again. After the abort the platform owns monitoring again and checks the hosts itself, so the engine stays frozen and probes nothing. The same digest is never read again, and the app looks for another export only after an hour (the local record marks the refusal, and a platform that already has the domain back with its `refused` set confirms an abort whose answer was lost), so an export that stays invalid does not loop. An export with a new digest is imported as usual.

After the commit the app asserts its outages through `SetIncident` in the `host-availability` category. An exported open outage continues under its exported ID and ends when the engine's own observations meet the policy's recovery threshold, like any other outage. Every other outage is opened and resolved under an idempotency key derived from the incident and the state, so restarts, retries and a second process notify nobody twice.

## Run locally

Use AMD64 or ARM64 Linux, Bun **1.4.4**, GNU tar and `zstd`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run dev
bun run check
bun run test
bun run build
```

`bun run dev` starts the real backend behind a local Platform stub that lists three sample hosts and answers probes, and hosts the UI in an isolated iframe. `bun run dev --fixtures` serves the UI operations from sample data instead, without the Linux runtime or a database. The stub page switches the slot, host ID, permissions (read and write, read only, none) and language. Only in fixture mode does it also offer a _Change policy elsewhere_ button, which provokes a save conflict. Set `APP_DEV_DATABASE_URL` to the superuser URL of a disposable PostgreSQL 18 to give the app its database; without one the app is ready but answers its operations with 503. `bun run test` runs the database and runtime tests when `APP_TEST_DATABASE_URL` points to such a server.

`bun run build` writes a `.tar.zst` development archive under `dist/`.

CI runs the UI flows in Chromium against the fixtures with `bun .github/scripts/ci/browser-ui.ts <built ui directory>`; set `PLAYWRIGHT_CHANNEL=chrome` or `msedge` to use an installed browser instead of Playwright's.

## Package and submit

The build produces `bin/app`, a generated `app.json` with target and source identity, `api/openapi.json`, `ui/` assets, `migrations/` and `LICENSE`. Releases go through the [Marketplace](https://github.com/RentnerProxy/marketplace), whose candidate build runs the same `bun run build` entrypoint and supplies `APP_PACKAGE_DIR`, `APP_TARGET`, `APP_SOURCE_REPOSITORY_ID` and `APP_SOURCE_COMMIT`.

- **Pre-flight:** `.github/workflows/candidate.yml` calls the Marketplace's reusable candidate workflow, pinned to a full commit of Marketplace `main`, on every pull request and push to `main`. It builds the exact commit under test (for a pull request its head, not the merge ref) offline in the sandboxed appliance image for `linux-amd64` and `linux-arm64`, validates archive, ELF and manifest, fails on any HIGH or CRITICAL Trivy finding, writes an SBOM, starts the package without a database until it reports readiness and seals it. A run from this repository is a development candidate that can never be published; a green run shows that the same commit will build when it is submitted.
- **Ownership:** `.github/marketplace-publisher.txt` holds the challenge `rentnerproxy-marketplace:<claimId>` of the repository claim. The Marketplace reads it from `main` for every submission, so keep it there.
- **Submit:** push the release commit to `main`, then submit `RentnerProxy/app-monitoring` with the full commit SHA from `git rev-parse HEAD`, the app ID, the version from `app.config.json` and both targets. The Marketplace builds exactly that commit in isolation, and its approval and signed catalog use the exact approved package digests.
- **Platform:** Monitoring 1.0.0 needs a platform that offers protocol 1.2.0: platform API and app protocol 1.1.0 or later and UI bridge 1.2.0 or later (see [Protocol version](#protocol-version)). An older platform refuses to install it.
