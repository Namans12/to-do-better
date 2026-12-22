# Nodes To-Do — Better (Dupe of [nodes-todo](https://github.com/Namans12/nodes-todo))

Third and furthest generation of **[`nodes-todo`](https://github.com/Namans12/nodes-todo)**, copied 2026-03-24. Takes the offline node-graph to-do app and adds Supabase auth and cloud sync, an Android build via Capacitor, a desktop build via Tauri, and Playwright end-to-end tests.

> ### This is the most complete version in the family
>
> `nodes-todo` → [`to-do-updated`](https://github.com/Namans12/to-do-updated) → **`to-do-better`**
>
> It contains **100% of `to-do-updated`'s files** plus 123 more. If you are picking one repo from this family to continue, pick this one.

> ### Check the branches before you start
>
> `master` (2026-03-24) is the merged trunk. Two branches sit one commit ahead, both from 2026-05-28 and **diverged from each other** — they are not a chain:
>
> - `best` — 27 files, +2184/−975
> - `update` — 14 files, +545/−160
>
> Neither was merged. See [Branches](#branches).

## What this repo is

Same core product: an offline-first to-do app whose tasks link to each other as nodes in a graph, where completing connected items drives progress on the parent. For the data model and API surface, see the **[canonical README in `nodes-todo`](https://github.com/Namans12/nodes-todo#readme)**.

What changed here is reach — the app stopped being local-only and grew real deployment targets.

## What this generation adds

### Authentication and cloud sync

Supabase-backed. Full offline-first behaviour is retained; the cloud is additive rather than required.

| File | original | here | Δ |
|---|---|---|---|
| `frontend/src/sync/repository.ts` | 1789 | 2835 | **+1046** |
| `frontend/src/sync/auth.ts` | 40 | 154 | +114 |
| `frontend/src/components/AuthScreen.tsx` | 127 | 240 | +113 |

A `supabase/` directory at the repo root holds the project configuration.

### Native wrappers

| Target | Path | Notes |
|---|---|---|
| Android | `frontend/android/` | Capacitor — app id `com.namans.todo`, app name "Nodes To-Do", `androidScheme: https` |
| Desktop | `frontend/src-tauri/` | Tauri shell |

Config in [`frontend/capacitor.config.ts`](frontend/capacitor.config.ts); rationale in [`docs/native-wrappers.md`](docs/native-wrappers.md).

### End-to-end testing

Playwright, with two configurations — `playwright.config.ts` for the local build and `playwright.supabase.config.ts` for the synced build. Specs live in `frontend/e2e/`.

### Continued graph work

| File | `to-do-updated` | here | Δ |
|---|---|---|---|
| `frontend/src/components/GraphView.tsx` | 2784 | 3453 | +669 |
| `frontend/src/context/AppContext.tsx` | 905 | 1194 | +289 |
| `app/src/routes/connections.ts` | 1228 | 1513 | +285 |
| `frontend/src/components/ConnectionView.tsx` | 601 | 771 | +170 |
| `app/src/tests/connections.test.ts` | 1280 | 1444 | +164 |

### Documentation

New under `docs/`:

- [`product-spec.md`](docs/product-spec.md) — replaces the `SPEC.md` dropped in the previous generation
- [`live-sync-pwa.md`](docs/live-sync-pwa.md) — sync and PWA design
- [`native-wrappers.md`](docs/native-wrappers.md) — Capacitor and Tauri setup
- [`typescript-audit-2026-03-24.md`](docs/typescript-audit-2026-03-24.md) — codebase audit
- [`rules.md`](docs/rules.md) — project conventions

## Tech Stack

**Backend** — Node.js · TypeScript (strict) · Hono 4 · SQLite via `better-sqlite3` · Drizzle ORM · Vitest · port `8080`

**Frontend** — React 19 · Vite 6 · Tailwind 3.4 · Framer Motion · Lucide · react-hot-toast

**Sync / auth** — Supabase

**Packaging** — Capacitor (Android) · Tauri (desktop)

**Testing** — Vitest (unit) · Playwright (E2E)

## Prerequisites

- Node.js LTS and npm
- A Supabase project, if you want auth and sync — copy `frontend/.env.example` to `.env` and fill it in
- Android Studio + JDK, only for the Android build
- Rust toolchain, only for the Tauri build

## Installation

```bash
git clone https://github.com/Namans12/to-do-better.git
cd to-do-better

cd app && npm install && npm run db:migrate
cd ../frontend && npm install
cp .env.example .env      # add Supabase credentials, or skip for offline-only
```

## Usage

```bash
cd app && npm run dev        # API on :8080
cd frontend && npm run dev   # UI
```

The API has no login, so it only accepts connections from this computer. To use local mode from another device, you have to opt in, and only on a network you trust: anyone on it can then read and change your tasks.

```bash
cd app && NODES_ALLOWED_HOSTS=192.168.1.5 npm run dev   # this computer's address on your network
cd frontend && npm run dev:host                         # then open http://192.168.1.5:3000
```

| Backend setting | Default | Purpose |
|---|---|---|
| `NODES_ALLOWED_HOSTS` | *(none)* | Extra addresses the app may be opened from, separated by commas |
| `NODES_HOST` | `127.0.0.1` | Address to listen on. Only needed to reach port 8080 directly from another device |
| `NODES_DATA_DIR` | `app/data` | Folder for the database, backups and templates |

### Android

```bash
cd frontend
npm run build
npx cap sync android
npx cap open android
```

### Desktop

```bash
cd frontend
npm run tauri dev
```

### Tests

```bash
cd app && npm test                              # backend unit tests
cd frontend && npx playwright test              # E2E, local
cd frontend && npx playwright test -c playwright.supabase.config.ts   # E2E, synced
```

## Branches

| Branch | Date | Ahead | Contents |
|---|---|---|---|
| `master` *(default)* | 2026-03-24 | — | Merged trunk, includes the TypeScript audit |
| `best` | 2026-05-28 | +1 | Broad pass — 27 files, +2184/−975 |
| `update` | 2026-05-28 | +1 | Narrower fix set — 14 files, +545/−160 |
| `codex/audit-typescript-codebase-for-improvements` | 2026-03-24 | — | Merged into `master` |

`best` and `update` are **siblings, not a sequence** — both branch from `master` on the same day and touch overlapping files. Diff them before merging either:

```bash
git diff origin/best origin/update
```

## Project Structure

```
app/                     Hono + SQLite backend (unchanged from the original)
frontend/
  src/
    sync/                Supabase sync, auth, repository layer
    components/          GraphView, TodoList, ConnectionView, AuthScreen, …
    context/AppContext.tsx
  android/               Capacitor Android project
  src-tauri/             Tauri desktop shell
  e2e/                   Playwright specs
  capacitor.config.ts
supabase/                Supabase project config
docs/                    product spec, sync design, wrappers, audit, rules
```

## Related Repositories

| Repo | Relationship |
|---|---|
| [`nodes-todo`](https://github.com/Namans12/nodes-todo) | Original. Cleanest offline-only version; holds the surviving `SPEC.md` |
| [`nodes-todo-backend`](https://github.com/Namans12/nodes-todo-backend) | The API standalone, with a feature-by-feature history |
| [`to-do-updated`](https://github.com/Namans12/to-do-updated) | Middle generation — sync and backups, no native wrappers |
