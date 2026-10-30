import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { GitCommit, WorktreeInfo } from '@shared/types'
import { git, gitLog, gitStatus } from './git'

const IDENT = ['-c', 'user.name=Forge', '-c', 'user.email=forge@localhost', '-c', 'commit.gpgsign=false']

/** The repository root containing dir, or null when it is not inside a git work tree. */
export async function repoRoot(dir: string): Promise<string | null> {
  const r = await git(dir, ['rev-parse', '--show-toplevel'])
  return r.ok && r.out.trim() ? resolve(r.out.trim()) : null
}

/**
 * Commit object holding the full current working tree (tracked changes AND untracked,
 * non-ignored files) on top of HEAD, built through a temporary index so the user's index
 * and working tree are never touched. Returns HEAD itself when the tree is clean.
 */
async function snapshotCommit(root: string): Promise<{ commit: string; dirty: boolean }> {
  const head = await git(root, ['rev-parse', '--verify', 'HEAD'])
  if (!head.ok) throw new Error('The worktree strategy needs a repository with at least one commit.')
  const headSha = head.out.trim()
  const tmpIndex = join(tmpdir(), `forge-index-${randomUUID()}`)
  const env = { GIT_INDEX_FILE: tmpIndex }
  try {
    const steps: string[][] = [['read-tree', 'HEAD'], ['add', '-A']]
    for (const s of steps) {
      const r = await git(root, s, undefined, env)
      if (!r.ok) throw new Error(`git ${s[0]} failed: ${r.err}`)
    }
    const tree = await git(root, ['write-tree'], undefined, env)
    if (!tree.ok) throw new Error(`git write-tree failed: ${tree.err}`)
    const headTree = await git(root, ['rev-parse', 'HEAD^{tree}'])
    if (tree.out.trim() === headTree.out.trim()) return { commit: headSha, dirty: false }
    const c = await git(root, [...IDENT, 'commit-tree', tree.out.trim(), '-p', headSha, '-m', 'Forge: snapshot of uncommitted changes for a subagent worktree'])
    if (!c.ok) throw new Error(`git commit-tree failed: ${c.err}`)
    return { commit: c.out.trim(), dirty: true }
  } finally {
    await fs.rm(tmpIndex, { force: true })
  }
}

/**
 * Create an isolated worktree for a subagent. The worktree starts from the user's current
 * state (uncommitted changes included) on a new branch, outside the project folder.
 * Returns the worktree info and the directory inside it that mirrors projectDir.
 */
export async function createWorktree(projectDir: string, dest: string, branch: string): Promise<{ info: WorktreeInfo; workDir: string }> {
  const root = await repoRoot(projectDir)
  if (!root) throw new Error('The project folder is not a git repository, so an isolated worktree cannot be created. Use the "serialized" or "shared" strategy instead.')
  const { commit, dirty } = await snapshotCommit(root)
  await fs.mkdir(join(dest, '..'), { recursive: true })
  const r = await git(root, ['worktree', 'add', '-b', branch, dest, commit])
  if (!r.ok) throw new Error(`Could not create a git worktree: ${r.err}`)
  const rel = relative(root, resolve(projectDir))
  const workDir = rel && !rel.startsWith('..') ? join(dest, rel) : dest
  return { info: { path: dest, branch, baseCommit: commit, repoRoot: root, state: 'active', snapshotOfUncommitted: dirty }, workDir }
}

/** Stage everything in the worktree (its own index) and return the binary diff against the base. */
export async function worktreeDiff(info: WorktreeInfo, opts: { stat?: boolean } = {}): Promise<string> {
  const add = await git(info.path, ['add', '-A'])
  if (!add.ok) throw new Error(`git add failed in the worktree: ${add.err}`)
  const args = ['diff', '--cached', '--no-ext-diff', '--binary']
  if (opts.stat) args.push('--stat')
  args.push(info.baseCommit)
  const d = await git(info.path, args)
  if (!d.ok) throw new Error(`git diff failed in the worktree: ${d.err}`)
  return d.out
}

export async function worktreeLog(info: WorktreeInfo): Promise<GitCommit[]> {
  return gitLog(info.path, 20)
}

export { gitStatus }

/** Commit whatever the agent left in its worktree to its branch, so the work survives cleanup. */
async function commitAll(info: WorktreeInfo, message: string): Promise<boolean> {
  await git(info.path, ['add', '-A'])
  const st = await git(info.path, ['diff', '--cached', '--quiet'])
  if (st.ok) return false // nothing staged
  const c = await git(info.path, [...IDENT, 'commit', '-q', '--no-verify', '-m', message])
  if (!c.ok) throw new Error(`Could not commit the subagent's work to ${info.branch}: ${c.err}`)
  return true
}

function parseConflicts(stderr: string): string[] {
  const files = new Set<string>()
  for (const line of stderr.split('\n')) {
    const m =
      /^error: patch failed: (.+?):\d+/.exec(line) ??
      /^error: (.+?): (?:does not match index|already exists in working directory|does not exist in index|No such file or directory)/.exec(line)
    if (m?.[1]) files.add(m[1].trim())
  }
  return [...files]
}

export interface IntegrationResult {
  ok: boolean
  /** nothing to integrate */
  empty: boolean
  conflicts: string[]
  files: string[]
  message: string
}

/**
 * Apply a worktree's changes to the main working tree. `git apply --check` runs first, so a
 * conflicting integration changes nothing and never overwrites the user's edits. On success
 * the worktree is committed and removed; its branch is deleted because the work now lives in
 * the main tree.
 */
export async function integrateWorktree(info: WorktreeInfo): Promise<IntegrationResult> {
  const patch = await worktreeDiff(info)
  if (!patch.trim()) return { ok: true, empty: true, conflicts: [], files: [], message: 'The subagent made no changes.' }
  const files = [...new Set([...patch.matchAll(/^diff --git a\/(.+?) b\//gm)].map((m) => m[1]!))]
  const patchFile = join(tmpdir(), `forge-patch-${randomUUID()}.diff`)
  await fs.writeFile(patchFile, patch)
  try {
    const check = await git(info.repoRoot, ['apply', '--check', '--binary', '--whitespace=nowarn', patchFile])
    if (!check.ok) {
      const conflicts = parseConflicts(check.err)
      return {
        ok: false,
        empty: false,
        conflicts: conflicts.length ? conflicts : files,
        files,
        message: `The changes conflict with the current project files, so nothing was applied. Conflicting: ${(conflicts.length ? conflicts : files).join(', ')}.\n${check.err}`
      }
    }
    const apply = await git(info.repoRoot, ['apply', '--binary', '--whitespace=nowarn', patchFile])
    if (!apply.ok) return { ok: false, empty: false, conflicts: parseConflicts(apply.err), files, message: `git apply failed: ${apply.err}` }
  } finally {
    await fs.rm(patchFile, { force: true })
  }
  await removeWorktree(info, { deleteBranch: true, commitMessage: 'Forge subagent work (integrated)' }).catch(() => undefined)
  return { ok: true, empty: false, conflicts: [], files, message: `Applied changes to ${files.length} file(s): ${files.join(', ')}` }
}

/**
 * Remove the worktree directory. The agent's work is committed to its branch first and the
 * branch is kept unless deleteBranch is set, so discarding is recoverable (git branch -D to drop it).
 */
export async function removeWorktree(info: WorktreeInfo, opts: { deleteBranch: boolean; commitMessage: string }): Promise<{ committed: boolean }> {
  let committed = false
  try {
    committed = await commitAll(info, opts.commitMessage)
  } catch {
    committed = false
  }
  const rm = await git(info.repoRoot, ['worktree', 'remove', '--force', info.path])
  if (!rm.ok) {
    // directory already gone (e.g. deleted by hand): let git forget it
    await git(info.repoRoot, ['worktree', 'prune'])
  }
  if (opts.deleteBranch) await git(info.repoRoot, ['branch', '-D', info.branch])
  return { committed }
}

/** True when `p` is inside dir (no symlink resolution; used for bookkeeping only). */
export function isWithin(dir: string, p: string): boolean {
  const rel = relative(resolve(dir), resolve(p))
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..')
}
