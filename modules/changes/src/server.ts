import { defineServerModule } from '@kaizen/module-sdk';
import {
  branches,
  commitDetail,
  listPullRequests,
  localMidnight,
  log,
  pullRequest,
  status,
  untrackedFileDiff,
  userEmail,
  workingDiff,
  type Commit,
  type FileDiff,
} from '@kaizen/git';

interface ProjectRef {
  id: string;
  name: string;
  path: string;
  isGit: boolean;
}

export interface DayProject {
  project: { id: string; name: string };
  commits: Commit[];
  uncommitted: number;
  branch: string | null;
  error?: string;
}

/**
 * Changes: a read-only view of each project's git state. Nothing here can stage, commit,
 * checkout or push. You review here and act in your editor (or, later, through agents).
 */
export default defineServerModule({
  id: 'changes',
  name: 'Changes',
  description: 'Read-only git: working tree, history, branches, diffs and pull requests.',
  setup(ctx) {
    async function repo(projectId: unknown): Promise<ProjectRef> {
      const p = (await ctx.invoke('projects', 'resolve', { id: projectId })) as ProjectRef;
      if (!p.isGit) throw new Error(`${p.name} is not a git repository`);
      return p;
    }

    return {
      async status({ projectId }: { projectId: string }) {
        return status((await repo(projectId)).path);
      },

      /** Diff for one working-tree file. `kind` says which side to compare. */
      async fileDiff({
        projectId,
        path,
        kind,
      }: {
        projectId: string;
        path: string;
        kind: 'staged' | 'unstaged' | 'untracked';
      }): Promise<FileDiff | null> {
        const { path: cwd } = await repo(projectId);
        if (kind === 'untracked') return untrackedFileDiff(cwd, path);
        const files = await workingDiff(cwd, { path, staged: kind === 'staged' });
        return files[0] ?? null;
      },

      async log({ projectId, ref, limit = 50, skip = 0 }: { projectId: string; ref?: string; limit?: number; skip?: number }) {
        return log((await repo(projectId)).path, { ref, limit, skip });
      },

      async commit({ projectId, hash }: { projectId: string; hash: string }) {
        return commitDetail((await repo(projectId)).path, hash);
      },

      async branches({ projectId }: { projectId: string }) {
        return branches((await repo(projectId)).path);
      },

      async pullRequests({ projectId, state = 'open' }: { projectId: string; state?: 'open' | 'closed' | 'merged' | 'all' }) {
        if (!['open', 'closed', 'merged', 'all'].includes(state)) throw new Error('Invalid state');
        return listPullRequests((await repo(projectId)).path, state);
      },

      async pullRequest({ projectId, number }: { projectId: string; number: number }) {
        return pullRequest((await repo(projectId)).path, Number(number));
      },

      /**
       * Your day across every active project: commits you made since midnight (on any branch)
       * and what's still uncommitted.
       */
      async today(): Promise<DayProject[]> {
        const projects = (await ctx.invoke('projects', 'list', { includeArchived: false })) as (ProjectRef & {
          status: string;
        })[];
        const since = localMidnight();
        const results = await Promise.all(
          projects
            .filter((p) => p.isGit && p.status === 'active')
            .map(async (p): Promise<DayProject> => {
              try {
                const email = await userEmail(p.path);
                const [commits, st] = await Promise.all([
                  log(p.path, { all: true, since, author: email ?? undefined, noMerges: true, limit: 100 }),
                  status(p.path),
                ]);
                return { project: { id: p.id, name: p.name }, commits, uncommitted: st.entries.length, branch: st.branch };
              } catch (err) {
                return {
                  project: { id: p.id, name: p.name },
                  commits: [],
                  uncommitted: 0,
                  branch: null,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            }),
        );
        return results.sort((a, b) => b.commits.length - a.commits.length || b.uncommitted - a.uncommitted);
      },
    };
  },
});
