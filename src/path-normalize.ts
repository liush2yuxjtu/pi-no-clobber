import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Strip leading `@` shorthand, `file://` URL wrapper, and expand leading `~`
 * to match Pi's built-in file tool path conventions.
 */
export function expandUserPath(rawPath: string): string {
  let cleaned = rawPath.trim();
  if (cleaned.startsWith("@") && cleaned.length > 1) {
    cleaned = cleaned.slice(1);
  }
  if (cleaned.startsWith("file://")) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      // Keep original string if malformed URL.
    }
  }
  if (cleaned === "~") {
    return os.homedir();
  }
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return cleaned;
}

/**
 * Canonicalize a path even if the target file or nested parent directories
 * do not exist yet. Existing ancestors are resolved through `fs.realpathSync`
 * so symlinked roots (e.g., `/var` vs `/private/var` on macOS) and relative
 * paths (`./src/a.ts` vs `/abs/repo/src/a.ts`) always produce the same key.
 */
export function normalizeTargetPath(rawPath: string, cwd: string): string {
  const expanded = expandUserPath(rawPath);
  const baseDir = resolveExistingRealpath(cwd);
  const resolved = path.resolve(baseDir, expanded);

  try {
    return fs.realpathSync.native
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    // Target does not exist yet: walk up to the deepest existing ancestor.
  }

  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.normalize(resolved);
    }
    trailingSegments.push(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = fs.realpathSync.native
        ? fs.realpathSync.native(cursor)
        : fs.realpathSync(cursor);
      trailingSegments.reverse();
      return path.normalize(path.join(realAncestor, ...trailingSegments));
    } catch {
      // Keep walking up.
    }
  }
}

export function resolveExistingRealpath(dirPath: string): string {
  const absolute = path.resolve(dirPath);
  try {
    return fs.realpathSync.native
      ? fs.realpathSync.native(absolute)
      : fs.realpathSync(absolute);
  } catch {
    return path.normalize(absolute);
  }
}

/**
 * Locate the canonical repository root by walking upward from `cwd` for `.git`.
 * Falls back to canonical `cwd` when outside any Git repository.
 */
export function findRepoRoot(cwd: string): string {
  const canonicalCwd = resolveExistingRealpath(cwd);
  let cursor = canonicalCwd;

  while (true) {
    const dotGit = path.join(cursor, ".git");
    if (fs.existsSync(dotGit)) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return canonicalCwd;
    }
    cursor = parent;
  }
}

/**
 * Read the current Git branch name directly from `.git/HEAD` (including
 * linked worktrees where `.git` is a gitdir file) without spawning `git`.
 */
export function detectGitBranch(repoRoot: string): string {
  try {
    const dotGitPath = path.join(repoRoot, ".git");
    if (!fs.existsSync(dotGitPath)) {
      return "none";
    }
    const stat = fs.statSync(dotGitPath);
    let gitDir = dotGitPath;
    if (stat.isFile()) {
      const pointer = fs.readFileSync(dotGitPath, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match?.[1]) {
        return "unknown";
      }
      gitDir = path.resolve(repoRoot, match[1].trim());
    }
    const headPath = path.join(gitDir, "HEAD");
    const headContent = fs.readFileSync(headPath, "utf8").trim();
    if (headContent.startsWith("ref: ")) {
      const ref = headContent.slice("ref: ".length).trim();
      if (ref.startsWith("refs/heads/")) {
        return ref.slice("refs/heads/".length);
      }
      return ref;
    }
    if (headContent.length >= 7) {
      return `detached@${headContent.slice(0, 7)}`;
    }
    return "detached";
  } catch {
    return "unknown";
  }
}

export function formatDisplayPath(normalizedPath: string, repoRoot: string): string {
  const rel = path.relative(repoRoot, normalizedPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return normalizedPath;
}
