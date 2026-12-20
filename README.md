# Kaizen

A workbench for software engineers who want to get 1% better every day.
You command, review and reflect here. **You never write code here.**

See [docs/PLAN.md](docs/PLAN.md) for the full plan and roadmap.

## Run it

Requires Node ≥ 22.13 and pnpm.

```bash
pnpm install
pnpm dev        # opens the Kaizen desktop window with hot reload
pnpm test       # kernel tests
pnpm typecheck  # all packages
pnpm build      # production bundles in apps/desktop/out
```

Shortcuts: `⌘K` command palette · `⌘\` activity panel · `g t` Today · `g ,` Settings · `⌥Space` show/hide Kaizen from anywhere.

## Layout

```
apps/desktop          Electron app: main (kernel + window/tray/hotkey), preload (bridge), renderer (shell UI)
packages/core         Kernel: SQLite (node:sqlite), migrations, event bus, settings, module registry
packages/module-sdk   The module contract: defineServerModule / defineClientModule, typed clients
modules/today         Today dashboard module
```

## Writing a module

A module has a **server** half (main process: database, events, procedures) and a **client** half (renderer: page, widgets, ⌘K commands).

```ts
// server.ts
export default defineServerModule({
  id: 'notes',
  name: 'Notes',
  migrations: [{ id: '001', up: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)' }],
  setup: (ctx) => ({
    list: () => ctx.db.prepare('SELECT * FROM notes').all(),
  }),
});

// client.tsx
import type server from './server';
const api = moduleClient<typeof server>('notes'); // fully typed: api.list() → Promise<...>
export default defineClientModule({ id: 'notes', title: 'Notes', icon: NotebookPen, nav: { order: 20, shortcut: 'n' }, page: NotesPage });
```

Register the server half in `apps/desktop/src/main/index.ts` and the client half in `apps/desktop/src/renderer/src/modules.ts`.
