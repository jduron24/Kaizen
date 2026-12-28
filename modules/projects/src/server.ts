import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { defineServerModule } from '@kaizen/module-sdk';
import {
  addWorktree,
  applyUpdate,
  branchList,
  canUndoUpdate,
  createBranch,
  fetchBranches,
  listWorktrees,
  prepareUpdate,
  repoRoot,
  summarize,
  switchBranch,
  undoUpdate,
  updateStatus,
  type AppliedUpdate,
  type BranchList,
  type BranchRef,
  type GitSummary,
  type SwitchResult,
  type UpdatePlan,
  type UpdateStatus,
  type WorktreeBranch,
} from '@kaizen/git';
import { worktreeFolder } from './branchName';
import { findImages, readImage, type FoundImages } from './icon';

export type ProjectStatus = 'active' | 'paused' | 'archived';
const STATUSES: ProjectStatus[] = ['active', 'paused', 'archived'];

/** `auto` is the web app's own icon if there is one; `none` is a plain folder. */
export type IconChoice = { kind: 'auto' } | { kind: 'none' } | { kind: 'upload' } | { kind: 'file'; path: string };

export interface Project {
  id: string;
  /** For a worktree, the main project's name and the branch: `Kaizen · feat/login`. */
  name: string;
  /** The main project, if this is a worktree of one. Notes, saved commands and the icon belong to it. */
  parentId: string | null;
  /** The main project's name, without the branch. */
  projectName: string;
  /** Known worktrees of this project. */
  worktrees: number;
  path: string;
  description: string;
  status: ProjectStatus;
  tags: string[];
  pinned: boolean;
  isGit: boolean;
  icon: IconChoice;
  createdAt: string;
  updatedAt: string;
}

/** A folder on a project's repository: the main one or a worktree. Each is a project of its own. */
export interface ProjectWorktree {
  id: string;
  path: string;
  branch: string | null;
  /** The branch, or the folder's name when it isn't on one. */
  label: string;
  main: boolean;
  /** Changed and untracked files. */
  changes: number;
}

export interface ProjectDetail extends Project {
  exists: boolean;
  git: GitSummary | null;
}

interface Row {
  id: string;
  name: string;
  path: string;
  description: string;
  status: ProjectStatus;
  tags: string;
  pinned: number;
  is_git: number;
  /** Null for automatic, `none`, `file:<path in the project>`, or an uploaded image as a data URL. */
  icon: string | null;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
}

function iconChoice(icon: string | null): IconChoice {
  if (icon === null) return { kind: 'auto' };
  if (icon.startsWith('file:')) return { kind: 'file', path: icon.slice(5) };
  return { kind: icon === 'none' ? 'none' : 'upload' };
}

/** How long to trust a search for a project's own icon. */
const ICON_SEARCH_MS = 10 * 60_000;

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const v = value.trim();
  if (v.length > max) throw new Error(`${field} is too long (max ${max})`);
  return v;
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('tags must be a list');
  const tags = value.map((t) => text(t, 'tag', 40).toLowerCase()).filter(Boolean);
  return [...new Set(tags)].slice(0, 20);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export interface UpdateProjectInput {
  id: string;
  name?: string;
  description?: string;
  status?: ProjectStatus;
  tags?: string[];
  pinned?: boolean;
}

export default defineServerModule({
  id: 'projects',
  name: 'Projects',
  description: 'The repos you work on.',
  migrations: [
    {
      id: '001-projects',
      up: `
        CREATE TABLE projects (
          id          TEXT PRIMARY KEY,
          name        TEXT NOT NULL,
          path        TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL DEFAULT '',
          status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
          tags        TEXT NOT NULL DEFAULT '[]',
          pinned      INTEGER NOT NULL DEFAULT 0,
          is_git      INTEGER NOT NULL DEFAULT 0,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL
        );
      `,
    },
    { id: '002-icon', up: 'ALTER TABLE projects ADD COLUMN icon TEXT;' },
    // A worktree is a project whose name is its branch. It's archived while its folder is gone, which keeps its chats.
    { id: '003-worktrees', up: 'ALTER TABLE projects ADD COLUMN parent_id TEXT;' },
  ],
  setup(ctx) {
    const { db } = ctx;
    const byId = db.prepare('SELECT * FROM projects WHERE id = ?');

    const byPath = db.prepare('SELECT * FROM projects WHERE path = ?');
    const countWorktrees = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE parent_id = ? AND status != 'archived'");

    function findRow(id: unknown): Row {
      if (typeof id !== 'string') throw new Error('id must be a string');
      const row = byId.get(id) as Row | undefined;
      if (!row) throw new Error('Project not found');
      return row;
    }
    function toProject(r: Row): Project {
      const parent = r.parent_id ? (byId.get(r.parent_id) as Row | undefined) : undefined;
      return {
        id: r.id,
        name: parent ? `${parent.name} · ${r.name}` : r.name,
        parentId: parent?.id ?? null,
        projectName: (parent ?? r).name,
        worktrees: (countWorktrees.get(r.id) as { n: number }).n,
        path: r.path,
        description: r.description,
        status: r.status,
        tags: JSON.parse(r.tags) as string[],
        pinned: r.pinned === 1,
        isGit: r.is_git === 1,
        icon: iconChoice((parent ?? r).icon),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    }
    const find = (id: unknown): Project => toProject(findRow(id));
    /** The project itself, or the main project of a worktree. */
    const mainOf = (id: unknown): Project => {
      const p = find(id);
      return p.parentId ? find(p.parentId) : p;
    };
    const worktreeIds = (id: string) => (db.prepare('SELECT id FROM projects WHERE parent_id = ?').all(id) as { id: string }[]).map((r) => r.id);

    /** Record a worktree's folder, or bring its record up to date. */
    function saveWorktree(main: Project, path: string, branch: string | null): Row {
      const label = branch ?? basename(path);
      const now = new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO projects (id, name, path, is_git, parent_id, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)').run(randomUUID(), label, path, main.id, now, now);
      // A worktree you added as a project before Kaizen knew about worktrees keeps its own name and notes.
      db.prepare("UPDATE projects SET name = ?, status = 'active' WHERE path = ? AND parent_id = ? AND (name != ? OR status != 'active')").run(label, path, main.id, label);
      return byPath.get(path) as unknown as Row;
    }

    const real = (path: string) => realpath(path).catch(() => path);

    /** The main project and every folder git knows for it. Null if the main folder isn't in Kaizen. */
    async function family(p: Project): Promise<{ main: Project; folders: { row: Row; branch: string | null }[] } | null> {
      const from = p.parentId ? find(p.parentId) : p;
      if (!from.isGit) return null;
      const found = await listWorktrees(from.path).catch(() => []);
      const first = found.find((w) => w.main);
      const row = first && (byPath.get(await real(first.path)) as Row | undefined);
      if (!row || row.parent_id) return null;
      const main = toProject(row);
      const folders = [{ row, branch: first.branch }];
      for (const w of found) if (!w.main) folders.push({ row: saveWorktree(main, await real(w.path), w.branch), branch: w.branch });
      const known = new Set(folders.map((f) => f.row.id));
      for (const id of worktreeIds(main.id)) if (!known.has(id)) db.prepare("UPDATE projects SET status = 'archived' WHERE id = ?").run(id);
      return { main, folders };
    }

    /** A worktree is named after its branch. */
    function relabel(p: Project, branch: string) {
      if (p.parentId) db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(branch, p.id);
    }

    // The last update per project, kept so Undo survives leaving the page or restarting.
    const lastUpdate = (id: string) => ctx.settings.get<AppliedUpdate | null>(`lastUpdate.${id}`, null);

    const searches = new Map<string, { at: number; found: Promise<FoundImages> }>();
    function search(p: Project, fresh = false): Promise<FoundImages> {
      const last = searches.get(p.id);
      if (last && !fresh && Date.now() - last.at < ICON_SEARCH_MS) return last.found;
      const found = findImages(p.path);
      searches.set(p.id, { at: Date.now(), found });
      return found;
    }

    const procedures = {
      /** Worktrees are left out unless you ask, so a repository counts once. */
      list({ includeArchived = true, includeWorktrees = false }: { includeArchived?: boolean; includeWorktrees?: boolean } = {}): Project[] {
        const rows = db
          .prepare(
            `SELECT * FROM projects ${includeArchived ? '' : "WHERE status != 'archived'"}
             ORDER BY pinned DESC, CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, name COLLATE NOCASE`,
          )
          .all() as unknown as Row[];
        const shown = new Set(rows.map((r) => r.id));
        return rows.filter((r) => !r.parent_id || (includeWorktrees && shown.has(r.parent_id))).map(toProject);
      },

      /** Cheap lookup for other modules (no git calls). */
      resolve({ id }: { id: string }): Pick<Project, 'id' | 'name' | 'path' | 'isGit' | 'parentId'> {
        const p = find(id);
        return { id: p.id, name: p.name, path: p.path, isGit: p.isGit, parentId: p.parentId };
      },

      async get({ id }: { id: string }): Promise<ProjectDetail> {
        const p = find(id);
        const exists = await isDirectory(p.path);
        return { ...p, exists, git: exists ? await summarize(p.path) : null };
      },

      /** Git summaries for many projects at once (branch, last commit, changes). */
      async summaries({ ids }: { ids: string[] }): Promise<Record<string, GitSummary | null>> {
        const projects = ids.slice(0, 200).map((id) => find(id));
        const entries = await Promise.all(
          projects.map(async (p) => [p.id, (await isDirectory(p.path)) ? await summarize(p.path) : null] as const),
        );
        return Object.fromEntries(entries);
      },

      async chooseFolder(): Promise<string | null> {
        return ctx.host.pickDirectory({ title: 'Add a project folder' });
      },

      async add({ path, name }: { path: string; name?: string }): Promise<Project> {
        const raw = text(path, 'path', 4096);
        if (!isAbsolute(raw)) throw new Error('Path must be absolute');
        if (!(await isDirectory(raw))) throw new Error(`Folder not found: ${raw}`);
        let resolved = await realpath(raw);
        const root = await repoRoot(resolved);
        if (root) resolved = await realpath(root); // a subfolder of a repo adds the whole repo

        const existing = db.prepare('SELECT id, name FROM projects WHERE path = ?').get(resolved) as
          | { id: string; name: string }
          | undefined;
        if (existing) throw new Error(`"${existing.name}" is already in Kaizen`);

        // A worktree of a project that's already here joins it.
        const tree = root ? (await listWorktrees(resolved).catch(() => [])) : [];
        const main = tree.find((w) => w.main);
        const mainRow = main && (byPath.get(await real(main.path)) as Row | undefined);
        if (mainRow && !mainRow.parent_id) {
          const at = await Promise.all(tree.map(async (w) => ({ ...w, path: await real(w.path) })));
          const project = toProject(saveWorktree(toProject(mainRow), resolved, at.find((w) => w.path === resolved)?.branch ?? null));
          ctx.events.emit('project.added', { id: project.id, name: project.name });
          return project;
        }

        const now = new Date().toISOString();
        const id = randomUUID();
        db.prepare(
          `INSERT INTO projects (id, name, path, is_git, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, name ? text(name, 'name', 120) || basename(resolved) : basename(resolved), resolved, root ? 1 : 0, now, now);
        const project = find(id);
        ctx.events.emit('project.added', { id: project.id, name: project.name });
        return project;
      },

      update(input: UpdateProjectInput): Project {
        const p = find(input.id);
        const next = { ...p };
        if (input.name !== undefined) next.name = text(input.name, 'name', 120) || p.name;
        if (input.description !== undefined) next.description = text(input.description, 'description', 4000);
        if (input.status !== undefined) {
          if (!STATUSES.includes(input.status)) throw new Error('Invalid status');
          next.status = input.status;
        }
        if (input.tags !== undefined) next.tags = cleanTags(input.tags);
        if (input.pinned !== undefined) next.pinned = Boolean(input.pinned);
        next.updatedAt = new Date().toISOString();

        db.prepare(
          `UPDATE projects SET name = ?, description = ?, status = ?, tags = ?, pinned = ?, updated_at = ? WHERE id = ?`,
        ).run(p.parentId ? findRow(p.id).name : next.name, next.description, next.status, JSON.stringify(next.tags), next.pinned ? 1 : 0, next.updatedAt, p.id);
        ctx.events.emit('project.updated', { id: p.id, name: next.name });
        return next;
      },

      /** The project's icon as a data URL; null to show a folder. */
      async icon({ id }: { id: string }): Promise<string | null> {
        const p = mainOf(id);
        const { icon } = byId.get(p.id) as unknown as Row;
        if (icon === 'none') return null;
        if (icon?.startsWith('data:')) return icon;
        const path = icon ? icon.slice(5) : (await search(p)).best;
        return path ? readImage(p.path, path).catch(() => null) : null; // moved or deleted since
      },

      /** The images in the project's folder, to pick an icon from. */
      images: ({ id }: { id: string }): Promise<FoundImages> => search(mainOf(id), true),

      image: ({ id, path }: { id: string; path: string }): Promise<string> => readImage(mainOf(id).path, text(path, 'path', 4096)),

      /** `upload` is a PNG data URL, needed when the choice is an upload. Nothing is written to the project's folder. */
      async setIcon({ id, icon, upload }: { id: string; icon: IconChoice; upload?: string }): Promise<true> {
        const p = mainOf(id);
        let value: string | null;
        if (icon.kind === 'auto') value = null;
        else if (icon.kind === 'none') value = 'none';
        else if (icon.kind === 'file') {
          await readImage(p.path, text(icon.path, 'path', 4096));
          value = `file:${icon.path}`;
        } else if (icon.kind === 'upload') {
          if (typeof upload !== 'string' || upload.length > 500_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(upload)) throw new Error('Invalid image');
          value = upload;
        } else throw new Error('Invalid icon');
        db.prepare('UPDATE projects SET icon = ?, updated_at = ? WHERE id = ?').run(value, new Date().toISOString(), p.id);
        ctx.events.emit('project.updated', { id: p.id, name: p.name });
        for (const w of worktreeIds(p.id)) ctx.events.broadcast('project.updated', { id: w });
        return true;
      },

      /** Removes the project from Kaizen only; files on disk are never touched. */
      remove({ id }: { id: string }): true {
        const p = find(id);
        if (p.parentId) throw new Error('This is a worktree. Remove it with `git worktree remove` in the terminal.');
        for (const gone of [...worktreeIds(p.id).map(find), p]) {
          db.prepare('DELETE FROM projects WHERE id = ?').run(gone.id);
          searches.delete(gone.id);
          ctx.events.emit('project.removed', { id: gone.id, name: gone.name });
        }
        return true;
      },

      async reveal({ id }: { id: string }) {
        await ctx.host.revealPath(find(id).path);
        return true as const;
      },

      async openInEditor({ id }: { id: string }) {
        await ctx.host.openInApp(find(id).path, ctx.settings.get('editorApp', 'Visual Studio Code'));
        return true as const;
      },

      async openInTerminal({ id }: { id: string }) {
        await ctx.host.openInApp(find(id).path, ctx.settings.get('terminalApp', 'Terminal'));
        return true as const;
      },

      async openRemote({ id }: { id: string }) {
        const p = find(id);
        const g = await summarize(p.path);
        if (!g?.webUrl) throw new Error('This project has no web remote');
        await ctx.host.openExternal(g.webUrl);
        return true as const;
      },

      /** How the current branch compares with the main branch. Local and quick; `null` if it isn't a git repo. */
      async branchUpdate({ id }: { id: string }): Promise<(UpdateStatus & { canUndo: boolean }) | null> {
        const p = find(id);
        const s = await updateStatus(p.path);
        const last = lastUpdate(p.id);
        return s && { ...s, canUndo: last ? await canUndoUpdate(p.path, last) : false };
      },

      /** Fetch the main branch and test the merge, without touching the working tree. */
      checkBranchUpdate: ({ id }: { id: string }): Promise<UpdatePlan> => prepareUpdate(find(id).path),

      /** Merge the main branch into the current one, exactly as checked. Never pushes. */
      async applyBranchUpdate({ id, branch, head, target }: { id: string; branch: string; head: string; target: string }): Promise<AppliedUpdate> {
        const p = find(id);
        const applied = await applyUpdate(p.path, { branch, head, target });
        ctx.settings.set(`lastUpdate.${p.id}`, applied);
        ctx.events.emit('project.branch.updated', { id: p.id, name: p.name, branch: applied.branch, from: applied.base });
        return applied;
      },

      async undoBranchUpdate({ id }: { id: string }): Promise<true> {
        const p = find(id);
        const last = lastUpdate(p.id);
        if (!last) throw new Error('Nothing to undo');
        await undoUpdate(p.path, last);
        ctx.settings.set(`lastUpdate.${p.id}`, null);
        ctx.events.emit('project.branch.update-undone', { id: p.id, name: p.name, branch: last.branch });
        return true;
      },

      /** Local and remote branches, as of the last fetch. `null` if there's no git repository with commits. */
      branches: ({ id }: { id: string }): Promise<BranchList | null> => branchList(find(id).path),

      /** Ask the remotes for new branches, then list them. */
      async refreshBranches({ id }: { id: string }): Promise<BranchList | null> {
        const p = find(id);
        await fetchBranches(p.path);
        return branchList(p.path);
      },

      /** Switch the project folder to another branch. Uncommitted changes come along, or it refuses. */
      async switchBranch({ id, name, remote = false }: { id: string; name: string; remote?: boolean }): Promise<SwitchResult> {
        const p = find(id);
        const r = await switchBranch(p.path, { name, remote: Boolean(remote) });
        relabel(p, r.branch);
        ctx.events.emit('project.branch.switched', { id: p.id, name: p.name, branch: r.branch });
        return r;
      },

      /** Create a local branch. `base` null means the current commit. Never pushes. */
      async createBranch({ id, name, base, switchTo = true }: { id: string; name: string; base: BranchRef | null; switchTo?: boolean }): Promise<{ branch: string }> {
        const p = find(id);
        const r = await createBranch(p.path, { name, base: base && { name: base.name, remote: Boolean(base.remote) }, switchTo: Boolean(switchTo) });
        if (switchTo) relabel(p, r.branch);
        ctx.events.emit('project.branch.created', { id: p.id, name: p.name, branch: r.branch, from: base?.name ?? null, switched: Boolean(switchTo) });
        return r;
      },

      /**
       * Every folder on this project's repository, the main one first, including worktrees made outside Kaizen.
       * `null` when there's nothing to switch between or add to: not a git repository, or its main folder isn't in Kaizen.
       */
      async worktrees({ id }: { id: string }): Promise<{ folder: string; worktrees: ProjectWorktree[] } | null> {
        const f = await family(find(id));
        if (!f) return null;
        const worktrees = await Promise.all(
          f.folders.map(async ({ row, branch }): Promise<ProjectWorktree> => ({
            id: row.id,
            path: row.path,
            branch,
            label: branch ?? basename(row.path),
            main: row.id === f.main.id,
            changes: (await summarize(row.path))?.changes ?? 0,
          })),
        );
        return { folder: `${f.main.path}-worktrees`, worktrees };
      },

      /** Make a worktree next to the main folder, on a new or existing branch. Never pushes. */
      async createWorktree({ id, branch: choice }: { id: string; branch: WorktreeBranch }): Promise<Project> {
        const f = await family(find(id));
        if (!f) throw new Error("Add the repository's main folder to Kaizen first.");
        const { main } = f;
        if (typeof choice?.name !== 'string' || !choice.name) throw new Error('Pick a branch');
        const made = await addWorktree(
          main.path,
          choice.kind === 'new'
            ? { kind: 'new', name: choice.name, base: choice.base && { name: choice.base.name, remote: Boolean(choice.base.remote) } }
            : { kind: 'existing', name: choice.name, remote: Boolean(choice.remote) },
          (branch) => {
            const folder = join(`${main.path}-worktrees`, worktreeFolder(branch));
            let free = folder;
            for (let n = 2; existsSync(free); n++) free = `${folder}-${n}`;
            return free;
          },
        );
        const project = toProject(saveWorktree(main, await real(made.path), made.branch));
        ctx.events.emit('project.worktree.created', { id: project.id, name: project.name, branch: made.branch, parentId: main.id });
        return project;
      },

      getEditorApp: () => ctx.settings.get('editorApp', 'Visual Studio Code'),
      setEditorApp({ app }: { app: string }) {
        const v = text(app, 'app', 100);
        if (!v) throw new Error('Editor app name is required');
        ctx.settings.set('editorApp', v);
        return v;
      },

      getTerminalApp: () => ctx.settings.get('terminalApp', 'Terminal'),
      setTerminalApp({ app }: { app: string }) {
        const v = text(app, 'app', 100);
        if (!v) throw new Error('Terminal app name is required');
        ctx.settings.set('terminalApp', v);
        return v;
      },
    };
    return procedures;
  },
});
