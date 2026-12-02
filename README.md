# RentnerProxy Monitoring

Official RentnerProxy app that watches the availability of proxy host upstreams, records outages and shows each host's state in the Proxy Hosts table. The app ID is `rentnerproxy.monitoring`. It is built on [app-template](https://github.com/RentnerProxy/app-template-ts), the [App SDK](https://www.npmjs.com/package/@rentnerproxy/app-contracts) contract 1.8.0 and [`@rentnerproxy/app-ui`](https://www.npmjs.com/package/@rentnerproxy/app-ui).

## What it does

- Lists the proxy hosts of its grant (`proxy.hosts.read.v1`) and probes the upstream of each host that has a policy (`diagnostics.upstream.probe.v2`). Monitoring is opt in per host and has the defaults and bounds of the built-in monitoring: every 60 s, 3 s timeout, expected status 200, 3 failures to open an outage, 2 successes to end it, 7 days, 1,440 samples and 100 outages kept.
- One scheduler per process batches due checks into at most 32 probes per request, pauses with jitter when the platform is busy, limits the probe budget or is unavailable, lists the hosts again when one was removed, disabled or lost its domain, and stops all work when a newer generation replaced the process.
- Classifies each probe result exactly like built-in monitoring (see `src/lib/monitoring/classify.ts`, tested against the SDK's upstream probe fixtures) and advances the state with the same thresholds (`src/lib/monitoring/state.ts`).
- Serves the `monitoring` provider, which reports one sample per monitored host with its state (`healthy`, `unhealthy`, `unknown` or `stale`) and latency, and operations for the overview, the host table column, a host policy and a host's samples and outages (`api/openapi.json`).
- Every app operation carries an `Idempotency-Key`, and the platform may deliver the same request again, for example after a lost response. `save-host-policy` is safe to repeat: saving the settings that are already stored changes nothing, and any other change needs the current `expectedVersion`. An operation whose repeat would change state again, such as one that appends, counts or sends something, must store each key with its result in the same transaction as the change and answer a repeat with the stored result.
- Hooks into the Proxy Hosts table like built-in monitoring, in the eight platform languages and with the platform's wording: an availability column, a Monitoring row action and the Monitoring dialog, all drawn by the platform with its own components.

## UI

The app has no navigation entry and no framed page. `api/openapi.json` declares two `x-rentnerproxy-extensions` entries for the Proxy Hosts table:

- **Upstream availability column** (`proxyHosts.table.column`): `get-host-cells` answers one cell per visible host with the availability badge, the last response duration and the time of the last check. The platform asks once per table page, drops the cells of hosts the user may not see and opens the Monitoring dialog on a click.
- **Monitoring row action** (`proxyHosts.table.rowAction`): opens the Monitoring dialog for the host. The platform passes the host ID in the document fragment; an ID that does not match the `HostSelector` pattern never reaches an operation.

The dialog is drawn through UI bridge 1.3.0: the app renders UI kit elements with `@rentnerproxy/app-ui` in its hidden sandboxed frame, and the platform draws them as its own dialog with title, tabs and footer, refreshed every 15 s:

- **Overview**: the current state, status and period filters sent to the server, a response duration chart, a strip of the last 40 checks, the incidents, and a checks table with search, column filters, sorting and paging. History loads in pages of 100, at most 300.
- **Settings**: the policy form, whose draft the platform holds, with Save, Discard and Close in the footer and the unsaved-change lock of the platform dialog. A policy that changes while the user edits keeps the draft and shows a conflict until the user discards. Stored or imported policies may hold a timeout up to 10,000 ms, but a save accepts at most 8,000 ms, so the form asks to lower it.

The dialog shows what the user's permission keys allow. Without `monitoring-read` it says that the user may not view monitoring and reads nothing; without `monitoring-write` it shows the settings read-only, with no form and no Save. A draft that loses write access is discarded with a notice. The keys only choose what to show: the platform still checks every call. A save refused with 403 turns the session read-only, and a refused read stops polling.

## Data

`migrations/0001-monitoring.sql` creates `host_check_policies`, `host_check_observations` and `host_check_incidents` with the columns and value ranges of the built-in tables, so that the legacy handoff export `rentnerproxy.monitoring` version 1 maps column by column. The app adds only its own columns: the lease of a running check, the probe revision it observed and a mark for imported outages. `proxy_hosts` caches the last listing, and `app_state` holds `engine.frozen`, which pauses the engine while an import writes the tables.

`migrations/0002-handoff-incidents.sql` adds `incident_outbox`: what each outage owes platform notifications, written by triggers in the transaction that opens, ends or deletes the outage.

`migrations/0003-incident-reassertions.sql` persists the number of repeated open-state assertions so each new assertion has its own idempotency key and retries reuse the same key across restarts.

## Protocol version

The manifest requires `platformApi` and `appProtocol` `>=1.1.0 <2.0.0`, because the app uses the handoff abort and availability of protocol 1.1.0 and filtered list results, and `uiBridge` `>=1.3.0 <2.0.0`, because the platform draws the dialog from UI kit elements. A platform below these versions refuses to install it. The platform tells each app the lower bound of its manifest ranges, so the app runs with platform API and app protocol 1.1.0 and UI bridge 1.3.0: it derives that with `negotiateVersions` from the package, accepts exactly those versions in the bootstrap and reports exactly the negotiated `appProtocol` at readiness. The provider API (`1.0.0`) and the UI bridge messages (`1.0.0`) keep their own wire versions.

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

`bun run dev` starts the real backend behind a local Platform stub that lists three sample hosts and answers probes. `bun run dev --fixtures` serves the operations from sample data instead, without the Linux runtime or a database. Set `APP_DEV_DATABASE_URL` to the superuser URL of a disposable PostgreSQL 18 to give the app its database; without one the app is ready but answers its operations with 503. `bun run test` runs the database and runtime tests when `APP_TEST_DATABASE_URL` points to such a server.

The stub's own frame stays empty, because the platform draws the dialog. To see it, start a platform checkout's dev server with `APP_UI_DEV_DIR` set to this repository's absolute `dist/dev-ui` path and `APP_UI_DEV_API` set to the stub URL followed by `dev/v1/platform-call`, then open `/dev/app-ui` there as the owner, choose the host row dialog, UI bridge 1.3.0, the keys `monitoring-read,monitoring-write` and the host ID `host-app`. The stub checks the preview user's keys against `api/openapi.json` like the platform does.

`bun run build` writes a `.tar.zst` development archive under `dist/`. The UI tests in `src/tests/ui` drive the dialog through the real UI bridge against a stand-in platform, and CI checks the packaged UI in Chromium.

## Package and submit

The build produces `bin/app`, a generated `app.json` with target and source identity, `api/openapi.json`, `ui/` assets, `migrations/` and `LICENSE`. Releases go through the [Marketplace](https://github.com/RentnerProxy/marketplace), whose candidate build runs the same `bun run build` entrypoint and supplies `APP_PACKAGE_DIR`, `APP_TARGET`, `APP_SOURCE_REPOSITORY_ID` and `APP_SOURCE_COMMIT`.

- **Pre-flight:** `.github/workflows/candidate.yml` calls the Marketplace's reusable candidate workflow, pinned to a full commit of Marketplace `main`, on every pull request and push to `main`. It builds the exact commit under test (for a pull request its head, not the merge ref) offline in the sandboxed appliance image for `linux-amd64` and `linux-arm64`, validates archive, ELF and manifest, fails on any HIGH or CRITICAL Trivy finding, writes an SBOM, starts the package without a database until it reports readiness and seals it. A run from this repository is a development candidate that can never be published; a green run shows that the same commit will build when it is submitted.
- **Ownership:** `.github/marketplace-publisher.txt` holds the challenge `rentnerproxy-marketplace:<claimId>` of the repository claim. The Marketplace reads it from `main` for every submission, so keep it there.
- **Submit:** push the release commit to `main`, then submit `RentnerProxy/app-monitoring` with the full commit SHA from `git rev-parse HEAD`, the app ID, the version from `app.config.json` and both targets. The Marketplace builds exactly that commit in isolation, and its approval and signed catalog use the exact approved package digests.
- **Platform:** Monitoring 1.1.1 needs platform API and app protocol 1.1.0 or later and UI bridge 1.3.0 or later (see [Protocol version](#protocol-version)). An older platform refuses to install it.
