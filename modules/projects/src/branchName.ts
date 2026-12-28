/** Quick feedback while typing. The server asks git itself before creating anything. */
export function branchNameProblem(name: string, taken: { short: string; remote: boolean }[]): string | null {
  if (!name) return null;
  if (/[\s~^:?*[\]\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|\/\.|\.lock(\/|$)/.test(name) || /^[-/.]|[/.]$/.test(name) || name === 'HEAD' || name === '@') {
    return "Git doesn't allow that name.";
  }
  const hit = taken.find((b) => b.short === name && !b.remote) ?? taken.find((b) => b.short === name);
  return hit ? (hit.remote ? 'That branch already exists on the remote. Switch to it instead.' : 'You already have a branch with that name.') : null;
}

/** The folder name for a branch's worktree: `feat/login` → `feat-login`. */
export const worktreeFolder = (branch: string) => branch.replace(/[/\\:]+/g, '-').replace(/^[.-]+/, '') || 'worktree';
