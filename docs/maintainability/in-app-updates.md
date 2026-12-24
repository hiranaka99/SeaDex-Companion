# In-app updates

The image starts `dist/server/launcher.js`, not the server. The launcher runs the app built into the image or, when `DATA_DIR/app-updates/active.json` names a bundle that is newer than the image and carries the same `runtime.json`, that bundle's `dist/server/index.js`.

A bundle holds `package.json`, `runtime.json`, `dist/server`, `dist/shared`, and `static`; it has no packages of its own and resolves the image's through a `node_modules` link the launcher creates. The launcher sets `DATA_DIR`, `SEADEX_LAUNCHER=1`, `SEADEX_IMAGE_ROOT`, and, for a bundle, `STATIC_DIR`.

On start it deletes the pointer when its bundle cannot run on this image (older or equal version, missing files, other runtime) and removes every bundle directory other than the active one and its `previous`.

`runtime.json` is the `RuntimeIdentity` from `server/runtime-identity.ts`: the Node.js major, a hash of the `Dockerfile` and entrypoint, a hash of `server/launcher.ts`, and every production package version from `package-lock.json`. The image computes it during the build, and the release workflow computes the same value for the bundle. Any difference means the release needs a new image, and `runtimeDifferences` turns the difference into the reasons the update dialog shows. The launcher must import only Node built-ins, because only its own source is hashed.

`server/updates.ts` reads the latest GitHub release, the `seadex-companion-update.json` manifest asset, and decides `in_app`, `image_required` (incompatible runtime or no manifest), or `unavailable` (not under the launcher, or an unreadable or invalid manifest).

`POST /api/update/install` refuses during a scan or an unfinished download job, downloads the bundle named by the manifest (64 MiB limit), checks its size and SHA-256, unpacks it with the regular-files-only reader in `server/tar.ts`, verifies its version and runtime, stages it (decompression and file writes are asynchronous, so the server keeps answering while a bundle unpacks), and writes `active.json` with `pending: true`. Once the response is closed, whether it was sent or its connection was lost during the install, the route asks `server/lifecycle.ts` for a restart: the server shuts down gracefully and exits with code 75, and the launcher starts the new copy.

The server sends `seadex:ready` over IPC once it listens; the launcher then clears `pending`. A pending bundle that exits before that message is rolled back: the launcher returns to `previous` (or the image's app), deletes the failed bundle, and records `last-failure.json`, which `/api/update-check` and `/api/update/status` report while the failed version is newer than the running one. Status parses that file again only when its file version changes, and reads the image's `package.json` once, since the image does not change while it runs. A bundle that started once is never rolled back automatically. Exit code 75 more than five times in a minute stops the launcher.
