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

Shortcuts: `⌘K` command palette · `⌘\` activity panel · `g t` Today · `g p` Projects · `g c` Changes · `g n` Notes · `g a` Agents · `g l` LLM Hub · `g ,` Settings · `⌥Space` show/hide Kaizen from anywhere · `⌘S` save note. `⌘E` latest chat · `⌘1`–`⌘5` chats you messaged in the last 30 minutes (in the left bar). In a project: `⌘J` to its terminal and back. In Changes: `⌘↵` commits. In a project's Terminal: `⌘T` new tab · `⌘W` close tab · `⌘1`–`⌘9` switch.

Open Kaizen from any terminal by typing `work`. Set it up once, from the repo root:
`mkdir -p ~/.local/bin && ln -s "$PWD/bin/work" ~/.local/bin/work` (`~/.local/bin` must be on your PATH).
It runs the built app with the same data as `pnpm dev`, rebuilds only when the source changed, signs Electron for this Mac so notifications work, and shows the existing window if Kaizen is already open. To pick up code changes, quit Kaizen (⌘Q) and run `work` again.

Run a throwaway instance with its own data (it won't collide with your normal one):
`KAIZEN_USER_DATA=/tmp/kaizen-scratch pnpm dev`
Add `KAIZEN_CLAUDE_HOME=… KAIZEN_CODEX_HOME=…` to send synced agent files somewhere other than `~/.claude` / `~/.codex` (your CLI logins are unaffected).

## Layout

```
apps/desktop          Electron app: main (kernel + window/tray/hotkey), preload (bridge), renderer (shell UI)
packages/core         Kernel: SQLite (node:sqlite), migrations, event bus, settings, module registry
packages/module-sdk   The module contract: defineServerModule / defineClientModule, typed clients, extension points
packages/ui           Shared React components (Button, Card, Tabs, useQuery, ErrorBoundary, …)
packages/llm          Claude Code / Codex CLI adapters: detection, login checks, streaming runs (subscriptions only)
packages/git          Read-only git (allow-listed commands; `update.ts`, `branch.ts`, `commit.ts` and `worktree.ts` are the exceptions) + diff/status parsers + GitHub PRs via `gh` + snapshots for undoing agent runs
modules/today         Today dashboard
modules/projects      Projects: register repos, git summary, create and switch branches, worktrees with their own chats and terminals, update a branch from main, project pages with tabs, project icons (the web app's own by default)
modules/changes       Working tree with stage, commit and push; history, branches, diffs, PRs, and a daily review of your commits
modules/llm           LLM Hub: subscriptions + plan limits, model profiles, usage, and "Ask": chats about a project that remember what was said, with a commit, PR or diff attached and your own notes beside each one, answered by Claude, Codex or one of your agents (`@name`)
modules/agents        Agents: define once, sync to Claude Code (subagent) and Codex (skill), run them on a project (they can edit files, with review and undo)
modules/terminal      Terminal tabs in every project, running your own shell in the project's folder (node-pty + xterm.js), with your handy commands saved above them
modules/database      Project Database tab: connect to Postgres by URL and explore tables, columns and foreign keys
modules/notifications Bell, pop-ups and macOS notifications when an agent, chat or long terminal command finishes, each opening its result
modules/notes         Notes, ADRs and Mermaid diagrams as markdown files, with full-text search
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

Modules extend each other through **extension points**. For example, Notes adds the *Notes* and *Architecture* tabs to every project page:

```ts
extensions: [{ point: 'project.tab', id: 'architecture', title: 'Architecture', component: ArchitectureTab }]
```

Existing points: `project.tab`, `project.overview`, `settings.section`, `nav.list` (below the page icons in the left bar; props `{ path }`), `nav.footer` (small widgets at the bottom of the left bar), `topbar.item` (top-right buttons; props `{ path }`). Server halves can call each other with `ctx.invoke('projects', 'resolve', { id })`. Server code gets Electron features (folder picker, Finder, browser, open in editor or terminal) through `ctx.host`, so modules never import Electron.

Notes live in `<data folder>/notes/<projectId | inbox>/*.md`. Edit them anywhere: Kaizen watches the folder.

Register the server half in `apps/desktop/src/main/index.ts` and the client half in `apps/desktop/src/renderer/src/modules.ts`.
