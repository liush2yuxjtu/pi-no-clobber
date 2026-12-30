import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  detectGitBranch,
  expandUserPath,
  findRepoRoot,
  formatDisplayPath,
  normalizeTargetPath,
} from "../src/path-normalize.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("normalizeTargetPath maps relative, absolute, @-prefixed, file://, and symlinked paths to the same key", () => {
  const root = makeTempDir("pi-nc-norm-");
  try {
    const repoDir = path.join(root, "repo");
    const srcDir = path.join(repoDir, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const targetFile = path.join(srcDir, "a.ts");
    fs.writeFileSync(targetFile, "export const x = 1;\n", "utf8");

    const symlinkRepo = path.join(root, "repo-link");
    fs.symlinkSync(repoDir, symlinkRepo);

    const expected = fs.realpathSync(targetFile);
    const variants = [
      normalizeTargetPath("./src/a.ts", repoDir),
      normalizeTargetPath("src/../src/a.ts", repoDir),
      normalizeTargetPath(targetFile, repoDir),
      normalizeTargetPath("@src/a.ts", repoDir),
      normalizeTargetPath(pathToFileURL(targetFile).href, repoDir),
      normalizeTargetPath("./src/a.ts", symlinkRepo),
      normalizeTargetPath(path.join(symlinkRepo, "src", "a.ts"), root),
    ];

    for (const v of variants) {
      assert.equal(v, expected);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("normalizeTargetPath canonicalizes non-existent nested files through existing symlinked ancestors", () => {
  const root = makeTempDir("pi-nc-nonexist-");
  try {
    const repoDir = path.join(root, "real-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const linkDir = path.join(root, "link-repo");
    fs.symlinkSync(repoDir, linkDir);

    const fromReal = normalizeTargetPath("./new-dir/sub/file.ts", repoDir);
    const fromLink = normalizeTargetPath(path.join(linkDir, "new-dir", "sub", "file.ts"), root);

    assert.equal(fromLink, fromReal);
    assert.equal(fromReal, path.join(fs.realpathSync(repoDir), "new-dir", "sub", "file.ts"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("expandUserPath expands ~ and strips leading @", () => {
  assert.equal(expandUserPath("~"), os.homedir());
  assert.equal(expandUserPath("~/foo/bar.ts"), path.join(os.homedir(), "foo/bar.ts"));
  assert.equal(expandUserPath("@./src/index.ts"), "./src/index.ts");
});

test("findRepoRoot and detectGitBranch work for standard repos, worktrees, detached HEAD, and non-git dirs", () => {
  const root = makeTempDir("pi-nc-git-");
  try {
    // 1. Standard repo with normal branch
    const repo = path.join(root, "repo");
    const sub = path.join(repo, "packages", "app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/leases\n", "utf8");

    const foundRoot = findRepoRoot(sub);
    assert.equal(foundRoot, fs.realpathSync(repo));
    assert.equal(detectGitBranch(foundRoot), "feat/leases");
    assert.equal(formatDisplayPath(path.join(foundRoot, "packages", "app", "index.ts"), foundRoot), "packages/app/index.ts");

    // 2. Detached HEAD
    fs.writeFileSync(path.join(repo, ".git", "HEAD"), "1234567890abcdef1234567890abcdef12345678\n", "utf8");
    assert.equal(detectGitBranch(foundRoot), "detached@1234567");

    // 3. Linked worktree (.git file pointing to gitdir)
    const wtGitDir = path.join(root, "wt-gitdir");
    const wtDir = path.join(root, "worktree-a");
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, "HEAD"), "ref: refs/heads/fix/collision\n", "utf8");
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    const wtRoot = findRepoRoot(wtDir);
    assert.equal(wtRoot, fs.realpathSync(wtDir));
    assert.equal(detectGitBranch(wtRoot), "fix/collision");

    // 4. Non-git directory
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain, { recursive: true });
    assert.equal(findRepoRoot(plain), fs.realpathSync(plain));
    assert.equal(detectGitBranch(plain), "none");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
