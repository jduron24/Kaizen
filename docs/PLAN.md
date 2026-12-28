# Kaizen: Plan

> A workbench for software engineers who want to get 1% better every day.
> You command, review and reflect here. **You never write code here.**

## 1. Product principles

1. **No editor, ever.** Code can be *viewed* (diffs, files, commits) but never typed. Code gets written in your IDE or by agents. Kaizen is the cockpit, not the engine.
2. **Flow first.** Every screen should answer "what should I do next?" Fewer clicks, a keyboard-driven command palette, one "Today" view.
3. **Modular.** Every feature is a module behind one contract. You can turn modules off, and others can write new ones.
4. **Local-first and private.** Your repos and notes stay on your machine. Kaizen never stores credentials: it uses the Claude Code and Codex CLIs you've already logged into with your subscriptions. Syncing or hosting comes later and is opt-in.


## 2. Core modules

| Module | What it does | Example actions |
|---|---|---|
| **Projects** | Register local repos and remotes; one home page per project | Add repo, set status, link GitHub, pin to Today |
| **Notes & Architecture** | Markdown notes, architecture decision records (ADRs), Mermaid/diagram notes, all attached to a project | "Why did we pick Postgres?", system diagram, onboarding notes |
| **LLM Hub** | Connect your **Claude (Pro/Max)** and **ChatGPT (Codex)** subscriptions through their official CLIs, check login status, choose a default model for each task, track runs and usage limits | Check Claude Code is logged in, choose Codex for reviews, see this week's runs |
| **Agents** | Define agents (prompt + model + tools/MCP + scope) and run them on a project; they edit the project folder, with a snapshot taken first | "Write tests for module X" → you review the diff → commit it or undo the run |
| **Changes** | Git view: working tree with stage, commit and push; branches, diffs, commits, PRs | Review a diff, commit and push it, leave a note on a commit, open a PR on GitHub |
| **Today (dashboard)** | Widgets that modules provide, shown in one view | Active projects, pending agent diffs, today's intent, open PRs |

Later modules: commit and productivity insights, a spaced-repetition learning deck, calendar integration, a team or shared mode, and a module marketplace.

## 3. Architecture (recommended)

Kaizen is a **desktop app** (Electron), not a web app. Launching it opens its own native window.

```
┌──────────── Renderer process: UI (React + Vite, TypeScript) ──────────┐
│  Shell: nav rail, command palette (⌘K), Today, module routes          │
│  Module UIs (Projects, Notes, LLM Hub, Agents, Changes, ...)          │
└───────────────▲───────────────────────────────────────────────────────┘
                │ Typed IPC (contextBridge preload + typed module clients)
┌───────────────┴──────── Main process: core (Node/TS) ─────────────────┐
│  Window, tray/menu bar, global hotkey, notifications, open at login   │
│  Module registry · Event bus · Job runner (agent runs)                │
│  Git adapter (simple-git, read-only)                                  │
│  LLM adapter: runs `claude -p` / `codex exec` (stream JSON)           │
│  Agent runner: same CLIs, in the project folder, with undo            │
│  SQLite (node:sqlite) · MD files · no secrets stored                  │
└───────────────────────────────────────────────────────────────────────┘
```

**Why this shape**
- **Electron.** The core is Node: it needs the filesystem, git, child processes (the CLIs) and SQLite. Electron's main process runs all of that directly, so there's no separate server or sidecar. Tauri would be lighter (about 10 MB against about 150 MB) but would need the Node core bundled as a sidecar. For a personal tool, the simpler path wins.
- **Desktop features from day one:** its own window and Dock icon, a menu bar/tray icon showing agent status, a global hotkey (e.g. ⌥Space) to bring Kaizen up, native notifications when an agent finishes, and optional launch at login.
- **Security:** the renderer has `contextIsolation` on and `nodeIntegration` off. The UI reaches the core only through a typed preload API, never through raw Node.
- **SQLite + Markdown.** Structured data (projects, runs, usage, streaks) goes in SQLite (Node's built-in `node:sqlite`, so there are no native modules to rebuild) in the app's data folder. Notes are plain `.md` files on disk, so they stay portable and are easy to search with grep or keep in git.
- **Tooling:** electron-vite for development (hot reload in the window) and electron-builder for packaging (signed `.dmg`, auto-update later).
- **TypeScript monorepo** (pnpm workspaces): `apps/desktop` (main, preload, renderer), `packages/core`, `packages/module-sdk`, `modules/*`. The core stays free of Electron-specific code, so a hosted version stays possible later.

### Module contract (what makes it modular)
```ts
export default defineModule({
  id: "notes",
  name: "Notes & Architecture",
  migrations: [...],              // its own DB tables
  server: { router, jobs, onEvent },   // API + background work
  client: { routes, navItem, widgets, commands }, // UI + ⌘K actions
  settings: schema,               // auto-rendered settings form
  permissions: ["fs:read", "llm:invoke"],
});
```
Modules talk to each other only through the **event bus** (`agent.run.completed`, `git.commit.detected`, `llm.run.finished`) and public APIs. That's what lets you rip one out, or lets someone else add one.

### LLM access: subscriptions only
Kaizen uses **no API keys**. It runs the official CLIs, which are already logged in with your subscriptions:
- **Claude Code** (Claude Pro/Max): `claude -p "<task>" --output-format stream-json`, run in the project's folder.
- **Codex** (ChatGPT Plus/Pro): `codex exec --json "<task>"`, or the Codex TypeScript SDK, which wraps the CLI and uses its login.

Rules:
- Kaizen **never reads, copies or stores** the OAuth tokens. Logging in is a one-time step you do in a terminal (`claude` / `codex login`), and Kaizen only checks that the login is there. This keeps Kaizen within Anthropic's and OpenAI's terms: it calls the official binaries and never takes over the subscription login itself.
- Anyone else who uses Kaizen installs and logs into their own CLIs.
- Each provider sits behind a shared `LlmProvider` interface (`ask`, `runAgent`, `status`), so adding a new subscription CLI later means writing one more adapter.
- What you give up: no dollar cost tracking (the plan limits apply instead), no embeddings or raw API parameters. If a later feature needs those, an API-key adapter can be added behind the same interface.

### The "no coding" constraint in code
- The diff and file viewers are read-only components, and no module receives a write-capable editor.
- Agents are the only thing that writes code, and only agents you've set to "can edit". They edit the project folder directly; Kaizen snapshots it first, shows what the run changed, and can undo it. Kaizen's agents never commit: you decide what goes in.

## 4. Data model (first pass)
- `projects` (id, name, path, remote_url, status, tags, pinned)
- `notes` (id, project_id, type: note|adr|diagram, file_path, title, updated_at)
- `llm_runs` (id, task, provider, model, project_id, prompt, context, status, result, tools used, tokens, duration). Provider status is detected live, not stored. Model profiles (task → provider + model) and the last-seen plan limits live in settings.
- `agents` (id, name, system_prompt, model_profile, tools, mcp_servers)
- `agent_runs` (id, agent_id, project_id, task, branch, status, diff_summary, duration)
- `events` (append-only log that powers insights later)

## 5. Roadmap

**Status:** Phases 0–3 are done; Phase 4 is in progress: agent builder + sync to Claude Code/Codex + run in Kaizen + editing files with review and undo are done (2026-12-21).

| Phase | Deliverable | "Done" means |
|---|---|---|
| **0. Foundation** (≈1 wk) | Monorepo, Electron app (`pnpm dev` opens the Kaizen window), typed IPC, SQLite, module registry, app shell, ⌘K | The window opens on launch, and an empty module shows up in the nav and the palette |
| **1. Projects + Notes** | Add repos, project pages, markdown notes/ADRs, Mermaid rendering | You'd use it daily for architecture notes |
| **2. Changes (read-only git)** | Branch/status/commit list and diff viewer for each project, plus GitHub PRs | You can review your day's changes without opening the IDE |
| **3. LLM Hub** | Find the installed CLIs and check they're logged in, model profiles, run and usage tracking, "ask about this project/diff" | Every LLM call goes through your subscriptions, routed here |
| **4. Agents** | Agent builder (Claude Code or Codex as the engine), runs that edit the project, live log stream, diff review → commit/undo | You hand off a real task and approve the output |
| **5. Insight & sharing** | Commit and cycle-time insights, AI weekly review, signed `.dmg` + auto-update, global hotkey and tray polish, docs for module authors | Someone else can install it and write a module |

Get each phase into your daily use before starting the next one; using it yourself is the real test.

## 6. Open questions
See the conversation / decisions log below.

## 7. Decisions log
- **2026-12-20:** LLM access uses Claude and ChatGPT/Codex subscriptions only, through their official CLIs. No API keys and no stored credentials.
- **2026-12-20:** Kaizen is a desktop app built with Electron, not a web app. The Node core runs in the main process, and the UI talks to it over typed IPC.
- **2026-12-20 (Phase 0):** used `node:sqlite` (built into Electron 45 / Node 24) instead of better-sqlite3, plus plain SQL migrations for each module instead of Drizzle, so there are no native modules to rebuild. Drizzle can be added later if queries get complex. Typed IPC uses a small custom proxy (`moduleClient<typeof server>`) instead of electron-trpc.
- **2026-12-20 (Phase 1):** notes are stored in Kaizen's data folder (`notes/<projectId | inbox>/*.md`), not inside your repos, so Kaizen never writes into a codebase. The folder decides the project, the frontmatter holds the id, title, type and ADR status, and SQLite is only a rebuildable search index (FTS5). A file watcher picks up edits made in other editors. Modules get Electron features (folder picker, Finder, browser, open in editor) through injected `HostServices`, and modules extend each other through extension points (`project.tab`, `project.overview`, `settings.section`).
- **2026-12-20 (Phase 2):** read-only git lives in a shared `@kaizen/git` package. It allows only certain subcommands, refuses flags that write or run programs (`--output`, `--ext-diff`, and others), overrides git config that changes output, sets `GIT_OPTIONAL_LOCKS=0`, and validates refs, hashes and paths (no option injection, no symlink escapes). Pull requests come through the `gh` CLI and your existing login, with no tokens stored (the same rule as LLM access). The diff viewer is custom instead of Monaco: it's lighter and needs no web workers or CSP exceptions. Modules can call each other on the server (`ctx.invoke`), and every module page, widget and tab sits behind an error boundary so one module's crash can't take down the app.
- **2026-12-20 (Phase 3):** the LLM Hub drives the official CLIs in their non-interactive modes. Claude Code runs as `claude -p --output-format stream-json --safe-mode --no-session-persistence`, and Codex runs as `codex exec --json --sandbox read-only --ephemeral`. Both are normalized into one stream of events in `@kaizen/llm`. Prompts go in on stdin (never in argv), and API-key environment variables are removed before launch so every call bills your subscription. Model names are validated so they can't be read as flags. Within a project the model can only read (Claude: the Read/Grep/Glob tools; Codex: its read-only sandbox). With no project it runs in an empty scratch folder with no tools. Plan limits (5-hour / 7-day) come from Claude Code's `rate_limit_event` (superseded 2026-12-21: both CLIs can be asked directly). Streamed tokens use *ephemeral* events (`ctx.events.broadcast`), which are delivered live but never stored, and they carry offsets so a view opened halfway through a run stitches the text exactly. Changes links into the Hub by route (`/projects/<id>/ask/commit/<hash>`), not by import, so each module still works without the other. The Daily Kaizen phase was dropped from the roadmap.
- **2026-12-20 (Phase 4, part 1):** agents are defined once in Kaizen and synced into the tools you code with: a Claude Code **subagent** (`~/.claude/agents/<name>.md`, with tool limits and a model) and a Codex **skill** (`~/.codex/skills/<name>/SKILL.md`). Both tools were verified to load the generated files. Agents are global by default and can be scoped to projects. Sync is off until you switch it on for each tool. Kaizen records a fingerprint of every file it writes and never touches a file it didn't write. A file edited elsewhere is never overwritten silently: you can import the edits or overwrite them. When Kaizen runs an agent itself, it uses the agent's preferred engine and falls back to the other subscription if that one isn't connected or is at ≥95% of a plan limit. Security fix found by dogfooding: in read-only runs Claude Code no longer gets a blanket `Read` allow rule, so it can't read outside the project (verified). Codex's sandbox can't limit reads, so it is told to stay in the project; that's a soft limit, and the UI says so.
- **2026-12-21 (Plan usage in the left bar):** plan limits are read from the CLIs without sending a prompt: Claude Code's `/usage` command and Codex's app server (`account/rateLimits/read`, marked experimental). They refresh on launch, on window focus, after runs, and every 5 minutes while visible, at most once a minute. The meter shows the limit closest to running out. `/usage` is human-readable text, so if it can't be parsed Kaizen keeps the last reading and says how old it is, and it stops asking a Claude version that doesn't know the command. Modules can add to the left bar through the new `nav.footer` extension point.
- **2026-12-21 (Update from main):** the first deliberate exception to read-only git. The Repository card can bring the main branch into the current branch. It fetches main, tests the merge in memory (`git merge-tree`), and only merges after you confirm. It uses merge rather than rebase, never pushes, and can be undone until the branch changes or is pushed. It refuses when there are uncommitted changes, conflicts, another git operation in progress, or ignored files that would be overwritten. The code is isolated in `packages/git/src/update.ts` and takes no git commands or free-form targets from callers; everything else still goes through the read-only wrapper.
- **2026-12-21 (Agents can edit files):** agents set to "can edit" now change files directly in the project folder, replacing the earlier plan to use a separate worktree per run. Direct edits are simpler for one person: the agent sees uncommitted work and installed dependencies, and you control what gets committed. To keep uncommitted work safe, Kaizen snapshots the project before and after each run, using its own index and object store in the data folder (`packages/git/src/snapshot.ts`), so the repo's index, objects and branches aren't touched. The run page shows what changed and can undo it, all or nothing; undo refuses if any of those files changed again. One editing run per project at a time. Verified limits: Claude Code gets no shell and can't write outside the project or into `.git`; Codex can run commands, but can't commit, use the network, or write outside the project and temp folders. Not covered: files git ignores, nested repositories, and telling your own edits apart from the agent's if you edit during a run. Snapshots are kept for 14 days. "Ask" is still read-only.
- **2026-12-21 (Chats in Ask):** a project's Ask tab is now a list of chats instead of a history of separate questions. Each chat remembers its own messages and nothing from other chats. A chat resumes its CLI session (`claude --resume`, `codex exec resume`), which keeps the files the model already read, so chats are now saved in the CLIs' own folders; agent runs and one-off questions in the LLM Hub still leave nothing behind. When the session can't be used (cleaned up by the CLI, a stopped or failed message, or a switch between Claude and Codex), Kaizen resends the conversation from its own database. A chat stays with whoever answered last, and answers one message at a time. Resumed Codex sessions report usage for the whole session, so Kaizen stores the previous total and subtracts it. Questions asked before chats existed were not converted: they open from Recent runs in the LLM Hub.
- **2026-12-21 (Agents in chats):** any message in an Ask chat can be answered by one of your agents: type `@name`, or pick it from the "who answers" menu. Kaizen suggests an agent when its name fits the question (a local word match, no model call) but never switches by itself. The agent uses its own instructions, engine, model and access for that one message, then the chat goes back to normal. Agents that edit keep the snapshot, review and undo. A chat now keeps one session per CLI and sends each one only the messages it missed, so a plan made with Claude can be built by a Codex agent and picked up by Claude again. Claude Code runs with `--system-prompt-snapshot off`, because a resumed session otherwise keeps its first system prompt. Undoing an agent's changes drops the chat's sessions, so the next answer is told about the undo.
- **2026-12-21 (Create and switch branches):** the second deliberate exception to read-only git, in `packages/git/src/branch.ts`. The Repository card can create a branch from any local or remote branch (default: main, freshly fetched) and switch branches; Changes → Branches can switch too. Uncommitted changes come along when git can carry them. Otherwise `git switch --no-overwrite-ignore` refuses before touching anything, ignored files such as `.env` included, and Kaizen lists the files in the way. It never forces, stashes, deletes or pushes, and won't leave commits that are on no branch. Agents, agent undo, updating from main and branch actions now share one lock per repository (`lockRepo`), so none of them can run under another.
- **2026-12-22 (Notes beside chats):** each Ask chat has its own notes box in the right-hand column, saved as you type. Notes are stored with the chat (`llm_chats.notes`), not as Markdown files in the Notes module, so they are deleted with it. They are private: never sent to Claude or Codex.
- **2026-12-22 (Terminal in projects):** every project has a Terminal tab with its own set of terminal tabs, so they can be found by project instead of in a separate terminal app. `node-pty` runs your login shell in the main process and `xterm.js` draws it. Shells keep running while you use the rest of Kaizen or hide the window, and end when Kaizen quits. Tabs are named after what's running in them unless you rename them. Output goes over live-only events, so nothing typed or printed is stored.
- **2026-12-22 (Notifications):** Kaizen tells you when a worker finishes: agent runs, chat answers, terminal commands that ran 30 seconds or more, and terminal programs that ring the bell. Notices sit behind a bell in the top bar and open the result when clicked; macOS shows them too while Kaizen is in the background. The window reports which page is on screen, so nothing is announced while you're looking at it. Runs you stop yourself are never announced.
- **2026-12-25 (Stage, commit and push):** the third deliberate exception to read-only git, in `packages/git/src/commit.ts`. Changes → Working tree can stage and unstage files, commit what's staged, and push, all in the same view. A commit takes only what's staged. Hooks run, and what a failing hook says is shown. A push always goes to the branch of the same name, even if the branch tracks main, and is never forced; if the remote has newer commits, Kaizen says so and pushes nothing. There is no amend, discard or pull. Staging and committing share the per-repository lock with agents. Agents still can't commit: only the buttons do.
- **2026-12-25 (Project Database tab):** each project can connect to one Postgres database by URL and show its live tables, columns, primary keys and declared foreign keys. Kaizen runs fixed catalog queries in a read-only transaction and saves only the last structure and connection target; the password stays in memory and must be re-entered after restart. Local connections use no TLS. Other remote hosts use verified TLS. By user choice, hosts ending in `.supabase.co` or `.supabase.com` use encrypted TLS without certificate verification, and the tab says “Encrypted, server not verified.” No records or SQL editing are shown.
- **2026-12-25 (Worktrees, part 1):** a project can have several folders on one repository, each on its own branch. A worktree is a row in `projects` with a `parent_id`, so everything that finds its folder through the project (chats, terminals, changes, agents, undo) works per worktree without knowing about them. Notes, saved commands, the icon and agent access belong to the main project (`sharedId` in the projects client). `projects.list` leaves worktrees out unless asked, so a repository counts once. The switcher beside the project's name lists what `git worktree list` says, so worktrees made in a terminal show up too; one whose folder is gone is archived, which keeps its chats. New ones go in `<project>-worktrees/<branch>`, and making one doesn't lock the main folder. New features must find their folder through the project and never assume one repository means one project. Still to come: a setup step (dependencies, `.env`) and removing worktrees from Kaizen.
