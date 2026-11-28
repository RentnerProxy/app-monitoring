# RentnerProxy Monitoring

Official RentnerProxy app that watches the availability of proxy host upstreams, records outages and shows each host's state in the Proxy Hosts table. The app ID is `rentnerproxy.monitoring`. It is built on [app-template](https://github.com/RentnerProxy/app-template) and the [App SDK](https://www.npmjs.com/package/@rentnerproxy/app-contracts) contract 1.2.0.

## Run locally

Use AMD64 or ARM64 Linux, Bun **1.4.4**, GNU tar and `zstd`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run dev
bun run check
bun run test
bun run build
```

`bun run dev` starts the real backend behind a local Platform stub and hosts the UI in an isolated iframe. Set `APP_DEV_DATABASE_URL` to the superuser URL of a disposable PostgreSQL 18 to give the app its database. `bun run test` runs the database tests when `APP_TEST_DATABASE_URL` points to such a server.

`bun run build` writes a `.tar.zst` development archive under `dist/`.
