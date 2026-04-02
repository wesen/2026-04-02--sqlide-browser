# Browser SQL IDE

A small browser-only SQL IDE built around:

- Go compiled to `GOOS=js GOARCH=wasm` for script splitting and editor helpers.
- SQLite Wasm running in a dedicated worker.
- OPFS-backed persistence when the browser context supports it.
- In-memory fallback when OPFS is unavailable.

## What is included

- `cmd/sqlide/main.go`: Go/Wasm bridge exported to the browser.
- `src/db-worker.js`: dedicated SQLite worker using the OO1 API.
- `src/main.js`: UI, RPC wiring, import/export, schema explorer.
- `scripts/build-go.mjs`: copies the matching `wasm_exec.js` and builds `main.wasm`.
- `vite.config.mjs`: dev and preview server headers for OPFS.

## Run locally

```bash
npm install
npm run dev
```

Then open the Vite URL in a modern browser.

## Build for production

```bash
npm run build
```

The build output will be in `dist/`.

## Notes

- OPFS persistence requires cross-origin isolation. The Vite config in this project sets the needed headers for local development.
- When those headers or OPFS APIs are unavailable, the app automatically falls back to an in-memory database.
- Database import/export works entirely in the browser. Importing a WAL-mode database is not supported by SQLite Wasm.
- The schema explorer lists tables, views, indexes, and triggers from `sqlite_schema`.

## Keyboard shortcuts

- `Ctrl/Cmd + Enter`: run the current statement.
- `Shift + Ctrl/Cmd + Enter`: run the whole editor buffer.
