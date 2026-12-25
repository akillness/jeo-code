/**
 * Isolated git worktree helper for write-enabled bot turns.
 * Always places worktrees outside `~/.jeo` and `botsHome` so sandbox policy
 * never rejects the mount root.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { assertValidBotWorkspace } from "./gate";

function sanitizePart(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "work";
}

export async function ensureBotWorktree(
  repoPath: string,
  slug: string,
  chatKey: string,
  botsHome: string,
): Promise<{ worktreePath: string; branch: string; created: boolean }> {
  const validRepo = await assertValidBotWorkspace(repoPath, botsHome);
  const topRes = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    cwd: validRepo,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (topRes.exitCode !== 0) {
    throw new Error(
      `Bot accessMode 'worktree-write' requires a git repository workspace, but '${validRepo}' is not inside a git repo. Use --access readonly or point --workspace at a git repo.`,
    );
  }
  const gitRoot = topRes.stdout.toString().trim();
  const rootParent = path.dirname(gitRoot);
  const baseName = path.basename(gitRoot);
  const wtRoot = path.join(rootParent, `.jeo-bot-worktrees`, baseName);
  const key = `${sanitizePart(slug)}-${sanitizePart(chatKey)}`;
  const wtPath = path.join(wtRoot, key);
  const branch = `jeo-bot/${key}`;

  if (fsSync.existsSync(path.join(wtPath, ".git"))) {
    return { worktreePath: wtPath, branch, created: false };
  }

  await fs.mkdir(wtRoot, { recursive: true });
  const branchCheck = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: gitRoot,
    stdout: "ignore",
    stderr: "ignore",
  });
  const addArgs =
    branchCheck.exitCode === 0
      ? ["git", "worktree", "add", wtPath, branch]
      : ["git", "worktree", "add", "-b", branch, wtPath, "HEAD"];
  const addRes = Bun.spawnSync(addArgs, {
    cwd: gitRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (addRes.exitCode !== 0) {
    const err = addRes.stderr.toString().trim() || addRes.stdout.toString().trim();
    throw new Error(`Failed to create bot worktree at ${wtPath}: ${err}`);
  }
  await assertValidBotWorkspace(wtPath, botsHome);
  return { worktreePath: wtPath, branch, created: true };
}
