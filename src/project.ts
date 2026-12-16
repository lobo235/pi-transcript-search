/**
 * Project scoping: which transcripts belong to "this project".
 *
 * Identity is the GIT REPO, not the cwd — `git rev-parse --git-common-dir` resolves a worktree or
 * a clone to the SAME common dir, so they share one project (the operator's "current repo/project"
 * wording). An override/exclusion map follows the lesson-projects pattern: it is NEVER read from a
 * repository, and it grows from observed need — an agent that cannot search the transcripts it needs
 * due to a mapping problem requests an entry (the agent-request loop).
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

/** Resolve a directory to its git-repo identity, or null when it is not in a repo. */
export function gitRepoIdentity(dir: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!out) return null;
    return path.resolve(dir, out);
  } catch {
    return null;
  }
}

/** An override/exclusion map: a repo identity (or cwd) mapped to another project, or excluded. */
export interface OverrideMap {
  /** repo identity -> project label to use instead (or null to exclude). */
  entries: Map<string, string | null>;
}

export function parseOverrideMap(text: string): OverrideMap {
  const entries = new Map<string, string | null>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("->");
    if (idx === -1) { entries.set(line, line); continue; }
    const from = line.slice(0, idx).trim();
    const to = line.slice(idx + 2).trim();
    entries.set(from, to === "-" || to === "" ? null : to);
  }
  return { entries };
}

/**
 * The project label for a directory: the override map wins when it names the dir or its repo,
 * otherwise the git-repo identity, otherwise the directory itself (a non-repo folder is its own
 * project — better a coarse label than none).
 */
export function projectFor(dir: string, map: OverrideMap): string {
  const direct = map.entries.get(dir);
  if (direct !== undefined) return direct ?? dir;
  const repo = gitRepoIdentity(dir);
  if (repo !== null) {
    const viaRepo = map.entries.get(repo);
    if (viaRepo !== undefined) return viaRepo ?? repo;
    return repo;
  }
  return dir;
}
