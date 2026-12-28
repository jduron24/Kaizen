export { findBinary, run, ExecError, spawnPath } from './exec';
export { git, tryGit, assertHash, assertRef, assertRelPath } from './git';
export { repoRoot, summarize, webUrl, type GitSummary, type GitCommitBrief } from './summary';
export {
  parseDiff,
  parseNumstat,
  untrackedDiff,
  formatDiff,
  unquote,
  displayPath,
  type FileDiff,
  type Hunk,
  type DiffLine,
  type DiffLineType,
  type FileStatus,
} from './diff';
export { parseStatus, type WorkingTreeStatus, type StatusEntry, type ChangeCode } from './status';
export {
  status,
  workingDiff,
  untrackedFileDiff,
  log,
  parseLog,
  commitDetail,
  branches,
  userEmail,
  localMidnight,
  type Commit,
  type CommitDetail,
  type Branch,
  type LogOptions,
} from './repo';
export { listPullRequests, pullRequest, type PullRequest, type PullRequestDetail } from './github';
export {
  updateStatus,
  prepareUpdate,
  applyUpdate,
  canUndoUpdate,
  undoUpdate,
  type UpdateStatus,
  type UpdatePlan,
  type AppliedUpdate,
} from './update';
export {
  branchList,
  fetchBranches,
  createBranch,
  switchBranch,
  type BranchRef,
  type BranchChoice,
  type BranchList,
  type SwitchResult,
} from './branch';
export { stageFiles, unstageFiles, commitStaged, pushTarget, pushBranch, type PushTarget, type CommitResult } from './commit';
export { listWorktrees, addWorktree, type Worktree, type WorktreeBranch } from './worktree';
export { lockRepo } from './write';
export { startSnapshot, takeTree, snapshotDiff, countChanges, undoChanges, type Snapshot, type UndoResult } from './snapshot';
