import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LeaseStore } from "../src/lease-store.ts";

function setupRepoAndStore(): {
  root: string;
  repoDir: string;
  baseDir: string;
  cleanup: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nc-store-"));
  const repoDir = path.join(root, "repo");
  const baseDir = path.join(root, "lease-base");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n", "utf8");

  return {
    root,
    repoDir,
    baseDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("LeaseStore blocks competing live owner across relative vs absolute path and leaves zero repo pollution", () => {
  const { repoDir, baseDir, cleanup } = setupRepoAndStore();
  try {
    let clock = 1_000_000;
    const store = new LeaseStore(repoDir, {
      baseDir,
      now: () => clock,
      isPidAlive: () => true,
    });

    const ownerA = { pid: 1001, sessionId: "sess-a", sessionName: "term-A", branch: "main" };
    const ownerB = { pid: 1002, sessionId: "sess-b", sessionName: "term-B", branch: "feat/x" };

    // Session A acquires via relative path
    const acqA = store.acquireLease({
      rawPath: "./src/app.ts",
      cwd: repoDir,
      owner: ownerA,
      tool: "edit",
      ttlMs: 60_000,
    });
    assert.equal(acqA.status, "acquired");

    // Zero repo pollution: neither repo root nor .git has any lease files
    assert.deepEqual(fs.readdirSync(repoDir).sort(), [".git", "src"]);
    assert.deepEqual(fs.readdirSync(path.join(repoDir, ".git")), ["HEAD"]);

    // Session A renews via absolute path
    clock += 10_000;
    const renewA = store.acquireLease({
      rawPath: path.join(repoDir, "src", "app.ts"),
      cwd: repoDir,
      owner: ownerA,
      tool: "write",
      ttlMs: 60_000,
    });
    assert.equal(renewA.status, "renewed");
    assert.equal(renewA.lease.expiresAt, clock + 60_000);

    // Session B collides via absolute path while A is live
    clock += 5_000;
    const conflictB = store.acquireLease({
      rawPath: path.join(repoDir, "src", "app.ts"),
      cwd: repoDir,
      owner: ownerB,
      tool: "edit",
      ttlMs: 60_000,
    });
    assert.equal(conflictB.status, "conflict");
    assert.equal(conflictB.holder.pid, 1001);
    assert.equal(conflictB.holder.sessionName, "term-A");
    assert.equal(conflictB.remainingMs, 55_000);

    // Session B cannot politely release Session A's lease
    const deniedRelease = store.releaseLease("./src/app.ts", repoDir, ownerB);
    assert.equal(deniedRelease.status, "not_owner");

    // Force-unlock succeeds and removes the lease
    const forced = store.forceUnlock("./src/app.ts", repoDir);
    assert.ok(forced);
    assert.equal(forced.pid, 1001);
    assert.equal(store.inspectPath("./src/app.ts", repoDir), null);
  } finally {
    cleanup();
  }
});

test("LeaseStore automatically reclaims expired TTL leases and dead-PID leases without deadlock", () => {
  const { repoDir, baseDir, cleanup } = setupRepoAndStore();
  try {
    let clock = 2_000_000;
    const alivePids = new Set<number>([2001, 2002, 2003]);
    const store = new LeaseStore(repoDir, {
      baseDir,
      now: () => clock,
      isPidAlive: (pid) => alivePids.has(pid),
    });

    const ownerA = { pid: 2001, sessionId: "sess-a", sessionName: "term-A" };
    const ownerB = { pid: 2002, sessionId: "sess-b", sessionName: "term-B" };
    const ownerC = { pid: 2003, sessionId: "sess-c", sessionName: "term-C" };

    // 1. TTL expiration reclamation
    const first = store.acquireLease({
      rawPath: "./src/app.ts",
      cwd: repoDir,
      owner: ownerA,
      tool: "edit",
      ttlMs: 30_000,
    });
    assert.equal(first.status, "acquired");

    clock += 30_001;
    const reclaimedByTtl = store.acquireLease({
      rawPath: "./src/app.ts",
      cwd: repoDir,
      owner: ownerB,
      tool: "write",
      ttlMs: 60_000,
    });
    assert.equal(reclaimedByTtl.status, "acquired");
    assert.equal(reclaimedByTtl.reclaimedReason, "expired");
    assert.equal(reclaimedByTtl.reclaimedFrom?.pid, 2001);

    // 2. Dead PID reclamation (even before TTL expires!)
    alivePids.delete(2002);
    clock += 1_000;
    const reclaimedByDeadPid = store.acquireLease({
      rawPath: "./src/app.ts",
      cwd: repoDir,
      owner: ownerC,
      tool: "edit",
      ttlMs: 60_000,
    });
    assert.equal(reclaimedByDeadPid.status, "acquired");
    assert.equal(reclaimedByDeadPid.reclaimedReason, "dead_pid");
    assert.equal(reclaimedByDeadPid.reclaimedFrom?.pid, 2002);

    // 3. Release all for ownerC prunes store dir cleanly
    const { released } = store.releaseAllForSession(ownerC);
    assert.equal(released.length, 1);
    assert.equal(fs.existsSync(store.storeDir), false);
  } finally {
    cleanup();
  }
});
