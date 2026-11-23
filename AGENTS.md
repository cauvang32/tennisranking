# Repository Guidelines

## Project Structure & Module Organization

This is a tennis-ranking application: an Express/PostgreSQL/Redis TypeScript API plus a React/Vite TypeScript SPA. Source entry points are `server.ts` (HTTP app), the `databases/postgresql/` adapter (composed in `databases/postgresql/index.ts`), and `worker.ts` (FCM worker); production runs their compiled files from `build/`. Keep route handlers in `routes/`, cross-cutting services in `lib/`, configuration in `config/`, and middleware in `middleware/`. The frontend lives in `src/`: application state in `src/app/`, shared UI in `src/components/`, API access in `src/api/`, and feature components in `src/features/<feature>/`. Shared API/domain contracts live in `shared/`. Put tests in `tests/`, `tests/unit/`, or `tests/frontend/`.

Database migrations are **numbered SQL files** in `migrations/` (e.g. `13-foo.sql`). The runner only applies files matching `^\d+.*\.sql$`, tracks them in `schema_migrations` with a SHA-256 checksum, and rejects applied files that were modified — never edit an applied migration, add a new numbered one. Unnumbered legacy `.sh`/`.sql` files in `migrations/` are manual-only and are skipped by the runner. Apply with `npm run migrate` (compiled) or `npm run migrate:source` (tsx).

## Build, Test, and Development Commands

- `npm install` installs dependencies (Node.js 22 is expected).
- `docker compose up -d postgres redis redis-queue` starts local backing services; use `docker compose up -d --build` when the worker image needs rebuilding.
- `npm run dev-full` runs Vite on port 5173 and Express on port 3001.
- `npm run build` type-checks and writes the frontend to `dist/` and the server runtime to `build/`; `npm run server` starts the compiled API.
- `npm test` runs the full Vitest suite; `npm run test:unit` limits it to unit tests; `npm run test:watch` is useful while developing.
- `npm run lint` checks backend, frontend, and tests with ESLint.
- `npm run typecheck` checks all TypeScript projects; `npm run check` runs the complete local validation sequence.
- The SPA is served from either `/` or `/tennis/`; pick the matching variant (`npm run deploy:subpath` / `deploy:subdomain`) — the React API client in `src/api/` handles both base paths.
- Production executes only compiled artifacts (`build/server.js`, `build/worker.js`); always deploy or roll back `dist/` and `build/` together. The compose `tennis-worker` service exposes a health endpoint on port 3002.

## Coding Style & Naming Conventions

Use ESM `import`/`export`, 2-space indentation, semicolons only where the surrounding file uses them, and English code/comments (the UI is Vietnamese). Use `.js` extensions in relative backend imports because NodeNext preserves them for compiled ESM. Name router factories `createXxxRouter` and inject dependencies from `server.ts`; keep domain logic out of that thin entry point. Use lowercase kebab-case filenames where established (for example, `jwt-encryption.ts`), PascalCase React component files, and feature directories such as `src/features/cups/`.

Use parameterized database queries exclusively. Wrap asynchronous handlers with `asyncHandler`, validate input with `express-validator`, sanitize API responses, and invalidate the affected cache after mutations.

## Testing Guidelines

Write Vitest files as `*.test.ts` or `*.test.tsx`, mirroring the area under test; focused backend tests belong in `tests/unit/` and React tests in `tests/frontend/`. Cover success paths, validation failures, and authorization/security behavior when applicable. Run `npm run check` before opening a pull request; the repository does not define a coverage threshold.

## Commit & Pull Request Guidelines

Follow the existing Conventional Commit style: `feat: add cup brackets`, `fix: prevent stale closure`, or `chore: update dependencies`. Keep commits focused. Pull requests should explain the behavior change, list tests run, link related issues, and include screenshots for visible frontend changes. Call out migrations, configuration changes, or security-sensitive changes explicitly.

## Security & Configuration

Copy `.env.example` to `.env`; never commit secrets, credentials, uploaded data, or generated keys. Required authentication and CSRF secrets are validated at startup. Preserve cookie, CSRF, authorization, cache-invalidation, and parameterized-query patterns when modifying API behavior.

### Backup / restore

Full disaster recovery uses `pg_dump` in **custom format** (`.dump`), run inside the Postgres container via `docker exec` (the host has no `pg_dump`; `POSTGRES_CONTAINER` names the container, default `tennis-postgres`). The dump is self-describing — restoring it into a blank database recreates schema (tables, indexes, triggers, sequences) **and** data, so a brand-new host needs no manual migration.

- `GET /api/backup-file` → streams a fresh `.dump` for download (saved under `BACKUP_ROOT`, default `data/backups/`).
- `POST /api/restore-file` → upload a `.dump` (multipart, field `file` + `confirmRestore=true`); the archive is first replayed into a throwaway scratch database, then restored with `pg_restore --clean --if-exists --single-transaction` (one transaction, so a failure rolls back), then one cache notification is fired.
- `GET /api/backup` / `POST /api/restore` (JSON) are kept as a **read-only preview** for inspecting records; the JSON path no longer restores into a blank host because it must hand-map every column/table.

`pg_dump`/`pg_restore` connect as `DB_RESTORE_USER` when set (provisioned by `migrations/16-db-restore-role.sql`: an owner-level role that is **not** a superuser), otherwise as `DB_USER`. Prefer the reduced role: the restore endpoint replays an **uploaded** archive, and a superuser archive could reach `COPY ... PROGRAM`, `lo_export` and `ALTER SYSTEM`. `--disable-triggers` is not used — it needs superuser rights, and pg_dump restores every `TABLE DATA` entry before creating triggers, so no stats trigger fires mid-restore.

When a new table or column is added, the `.dump`/`.sql` paths pick it up automatically (no per-column code); only the JSON preview would need its export/insert lists updated if you keep using it.
