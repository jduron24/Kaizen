import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { defineServerModule } from '@kaizen/module-sdk';
import {
  applyUpdate,
  branchList,
  canUndoUpdate,
  createBranch,
  fetchBranches,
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
} from '@kaizen/git';
import { findImages, readImage, type FoundImages } from './icon';

export type ProjectStatus = 'active' | 'paused' | 'archived';
const STATUSES: ProjectStatus[] = ['active', 'paused', 'archived'];

/** `auto` is the web app's own icon if there is one; `none` is a plain folder. */
export type IconChoice = { kind: 'auto' } | { kind: 'none' } | { kind: 'upload' } | { kind: 'file'; path: string };

export interface Project {
  id: string;
  name: string;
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

const toProject = (r: Row): Project => ({
  id: r.id,
  name: r.name,
  path: r.path,
  description: r.description,
  status: r.status,
  tags: JSON.parse(r.tags) as string[],
  pinned: r.pinned === 1,
  isGit: r.is_git === 1,
  icon: iconChoice(r.icon),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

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
  ],
  setup(ctx) {
    const { db } = ctx;
    const byId = db.prepare('SELECT * FROM projects WHERE id = ?');

    function find(id: unknown): Project {
      if (typeof id !== 'string') throw new Error('id must be a string');
      const row = byId.get(id) as Row | undefined;
      if (!row) throw new Error('Project not found');
      return toProject(row);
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
      list({ includeArchived = true }: { includeArchived?: boolean } = {}): Project[] {
        const rows = db
          .prepare(
            `SELECT * FROM projects ${includeArchived ? '' : "WHERE status != 'archived'"}
             ORDER BY pinned DESC, CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, name COLLATE NOCASE`,
          )
          .all() as unknown as Row[];
        return rows.map(toProject);
      },

      /** Cheap lookup for other modules (no git calls). */
      resolve({ id }: { id: string }): Pick<Project, 'id' | 'name' | 'path' | 'isGit'> {
        const p = find(id);
        return { id: p.id, name: p.name, path: p.path, isGit: p.isGit };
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

        const now = new Date().toISOString();
        const project: Project = {
          id: randomUUID(),
          name: name ? text(name, 'name', 120) || basename(resolved) : basename(resolved),
          path: resolved,
          description: '',
          status: 'active',
          tags: [],
          pinned: false,
          isGit: Boolean(root),
          icon: { kind: 'auto' },
          createdAt: now,
          updatedAt: now,
        };
        db.prepare(
          `INSERT INTO projects (id, name, path, is_git, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(project.id, project.name, project.path, project.isGit ? 1 : 0, now, now);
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
        ).run(next.name, next.description, next.status, JSON.stringify(next.tags), next.pinned ? 1 : 0, next.updatedAt, p.id);
        ctx.events.emit('project.updated', { id: p.id, name: next.name });
        return next;
      },

      /** The project's icon as a data URL; null to show a folder. */
      async icon({ id }: { id: string }): Promise<string | null> {
        const p = find(id);
        const { icon } = byId.get(p.id) as unknown as Row;
        if (icon === 'none') return null;
        if (icon?.startsWith('data:')) return icon;
        const path = icon ? icon.slice(5) : (await search(p)).best;
        return path ? readImage(p.path, path).catch(() => null) : null; // moved or deleted since
      },

      /** The images in the project's folder, to pick an icon from. */
      images: ({ id }: { id: string }): Promise<FoundImages> => search(find(id), true),

      image: ({ id, path }: { id: string; path: string }): Promise<string> => readImage(find(id).path, text(path, 'path', 4096)),

      /** `upload` is a PNG data URL, needed when the choice is an upload. Nothing is written to the project's folder. */
      async setIcon({ id, icon, upload }: { id: string; icon: IconChoice; upload?: string }): Promise<true> {
        const p = find(id);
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
        return true;
      },

      /** Removes the project from Kaizen only; files on disk are never touched. */
      remove({ id }: { id: string }): true {
        const p = find(id);
        db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
        searches.delete(p.id);
        ctx.events.emit('project.removed', { id: p.id, name: p.name });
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
        ctx.events.emit('project.branch.switched', { id: p.id, name: p.name, branch: r.branch });
        return r;
      },

      /** Create a local branch. `base` null means the current commit. Never pushes. */
      async createBranch({ id, name, base, switchTo = true }: { id: string; name: string; base: BranchRef | null; switchTo?: boolean }): Promise<{ branch: string }> {
        const p = find(id);
        const r = await createBranch(p.path, { name, base: base && { name: base.name, remote: Boolean(base.remote) }, switchTo: Boolean(switchTo) });
        ctx.events.emit('project.branch.created', { id: p.id, name: p.name, branch: r.branch, from: base?.name ?? null, switched: Boolean(switchTo) });
        return r;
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
