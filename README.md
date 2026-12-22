# Nodes To-Do

A to-do app where tasks link to each other like nodes in a graph. Connect the steps of a bigger piece of work, see what is next, and watch the progress as you complete them.

It works offline, syncs between devices through Supabase if you want it to, and runs in the browser, on Android and on the desktop.

## Features

- **Groups** for your tasks, such as "Office" and "Home"
- **Connections** between tasks: a sequence, dependencies (one step unlocks the next), a branching tree, or simply related
- **GraphPlan**, a canvas where you drag tasks around and draw connections between them
- **Agenda and reminders**, including tasks that repeat daily, weekly or monthly
- **Search** by text, group, status, priority, reminder and connection type
- **Trash** that keeps deleted items for 30 days
- **Passcode lock** and customizable keyboard shortcuts
- **Backups and templates** in local mode

[`docs/product-spec.md`](docs/product-spec.md) describes how each part behaves.

## Two ways to run it

| | Cloud mode | Local mode |
|---|---|---|
| Data | Your Supabase project, plus a copy on each device | An SQLite file on this computer |
| Account | Email and password | None |
| Several devices | Yes, live | Only on your own network, if you allow it |
| Works offline | Yes, changes sync later | Always |
| Needs | The frontend only | The frontend and the backend in `app/` |

The frontend uses cloud mode when `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are set, and local mode otherwise.

## Getting started

You need a current Node.js LTS version with npm.

```bash
git clone https://github.com/Namans12/to-do-better.git
cd to-do-better
```

### Local mode

In one terminal, start the backend. It creates its database on first start.

```bash
cd app
npm install
npm run dev
```

In a second one, start the app and open http://localhost:3000.

```bash
cd frontend
npm install
npm run dev
```

The backend has no login, so it only accepts connections from this computer. To use local mode from another device, you have to opt in, and only on a network you trust: anyone on it can then read and change your tasks.

```bash
cd app && NODES_ALLOWED_HOSTS=192.168.1.5 npm run dev   # this computer's address on your network
cd frontend && npm run dev:host                         # then open http://192.168.1.5:3000
```

| Backend setting | Default | Purpose |
|---|---|---|
| `NODES_ALLOWED_HOSTS` | *(none)* | Extra addresses the app may be opened from, separated by commas |
| `NODES_HOST` | `127.0.0.1` | Address to listen on. Only needed to reach port 8080 directly from another device |
| `NODES_DATA_DIR` | `app/data` | Folder for the database, backups and templates |

### Cloud mode

1. In Supabase, open **SQL Editor** and run [`supabase/schema.sql`](supabase/schema.sql). It is safe to run again after an update.
2. Under **Authentication → Users**, add a user with an email and password. The app has no sign-up screen.
3. Under **Authentication → URL Configuration**, add the address of your website and `com.namans.todo://auth/callback` (for the Android and desktop apps) to the redirect URLs.
4. Copy `frontend/.env.example` to `frontend/.env` and fill in your project's URL and anon key. The anon key is meant to be public; never put the service role key there.
5. Run `npm install` and `npm run dev` in `frontend/`.

[`docs/live-sync-pwa.md`](docs/live-sync-pwa.md) explains how syncing works.

## Android and desktop

Both wrap the same frontend. Set up `frontend/.env` first, because its values are built into the app. [`docs/native-wrappers.md`](docs/native-wrappers.md) has the details.

**Android** needs Android Studio:

```bash
cd frontend
npm install
npm run android:sync
npm run android:open
```

**Desktop** needs the Rust toolchain:

```bash
cd frontend
npm install
npm run desktop:dev
```

## Tests

```bash
cd app && npm test                      # backend
cd frontend && npm test                 # cloud sync, sign-in links, passcode
cd frontend && npm run test:e2e         # the app in a browser, local mode
cd frontend && npm run test:e2e:supabase   # the sign-in screen, cloud mode
```

The browser tests need `npx playwright install chromium` once, and ports 3000 and 8080 free. They use a temporary database, never yours.

GitHub runs all of these on every pull request, along with the web build, the Android build and a check for known vulnerabilities.

## How it is built

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS
- **Backend (local mode):** Hono, SQLite, Drizzle ORM
- **Cloud mode:** Supabase (sign-in, Postgres, live updates)
- **Apps:** Capacitor for Android, Tauri for the desktop

```
app/src/                 backend for local mode
  routes/                one file per part of the API
  db/                    schema and migrations
frontend/
  src/components/        the views; graph/ holds the GraphPlan parts
  src/context/           the app's state
  src/sync/              cloud mode: cache, offline queue, live updates
  e2e/                   browser tests
  android/, src-tauri/   Android and desktop projects
supabase/schema.sql      the whole cloud database
docs/                    product spec, rules, sync and app notes
```

The backend's API, all under `/api`:

| Route | Purpose |
|---|---|
| `/groups`, `/groups/:id/todos` | Groups and the tasks in them |
| `/todos`, `/todos/batch` | Tasks, one by one or many at once |
| `/connections` | Connections between tasks |
| `/search`, `/trash`, `/activity` | Search, deleted items and history |
| `/backups`, `/templates`, `/sync` | Backups, templates, export and import |
