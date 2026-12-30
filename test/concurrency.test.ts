import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LeaseStore } from "../src/lease-store.ts";

const WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers",
  "lease-worker.ts",
);

interface RunningWorker {
  proc: ChildProcess;
  pid: number;
  send: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  killHard: () => Promise<void>;
}

async function spawnWorker(opts: {
  sessionId: string;
  sessionName: string;
  cwd: string;
  baseDir: string;
  ttlSeconds?: number;
}): Promise<RunningWorker> {
  const proc = spawn(process.execPath, [WORKER_PATH], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      WORKER_SESSION_ID: opts.sessionId,
      WORKER_SESSION_NAME: opts.sessionName,
      WORKER_CWD: opts.cwd,
      PI_NO_CLOBBER_DIR: opts.baseDir,
      WORKER_TTL_SECONDS: String(opts.ttlSeconds ?? 120),
    },
  });

  let stderr = "";
  proc.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const pending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });

  proc.on("message", (msg: Record<string, unknown>) => {
    if (msg.type === "ready") {
      readyResolve();
      return;
    }
    const id = String(msg.id ?? "");
    const waiter = pending.get(id);
    if (waiter) {
      pending.delete(id);
      if (msg.ok === false) {
        waiter.reject(new Error(String(msg.error ?? "Worker failed")));
      } else {
        waiter.resolve(msg);
      }
    }
  });

  proc.on("exit", (code, signal) => {
    const err = new Error(`Worker ${opts.sessionName} exited (code=${code}, signal=${signal}): ${stderr}`);
    readyReject(err);
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  });

  await readyPromise;

  let seq = 0;
  const send = (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = `${opts.sessionId}-${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      proc.send({ id, ...payload });
    });
  };

  const killHard = async (): Promise<void> => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill("SIGKILL");
    });
  };

  return { proc, pid: proc.pid!, send, killHard };
}

function createTempGitRepo(): { root: string; repoDir: string; baseDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nc-concur-"));
  const repoDir = path.join(root, "shared-repo");
  const baseDir = path.join(root, "lease-store");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "feat/shared-tree"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "src", "target.ts"), "export const value = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "race.ts"), "export const race = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "crash.ts"), "export const crash = 1;\n", "utf8");
  return {
    root,
    repoDir,
    baseDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("Real two-process concurrency reproduction (claude-code#76727): relative vs absolute collision, race exclusion, dead-PID reclaim, TTL expiry, and clean shutdown", async () => {
  const { repoDir, baseDir, cleanup } = createTempGitRepo();
  const store = new LeaseStore(repoDir, { baseDir });
  const workers: RunningWorker[] = [];

  try {
    const workerA = await spawnWorker({
      sessionId: "sess-real-a",
      sessionName: "terminal-alpha",
      cwd: repoDir,
      baseDir,
      ttlSeconds: 120,
    });
    const workerB = await spawnWorker({
      sessionId: "sess-real-b",
      sessionName: "terminal-beta",
      cwd: repoDir,
      baseDir,
      ttlSeconds: 120,
    });
    workers.push(workerA, workerB);

    assert.notEqual(workerA.pid, workerB.pid);

    await Promise.all([
      workerA.send({ action: "start" }),
      workerB.send({ action: "start" }),
    ]);

    // 1. Session A writes via relative path `./src/target.ts`
    const resA = await workerA.send({
      action: "tool_call",
      toolName: "write",
      input: { path: "./src/target.ts", content: "export const value = 2;\n" },
    });
    assert.equal(resA.blocked, false);

    // 2. Session B edits the SAME normalized file via absolute path -> cleanly blocked!
    const absTarget = path.join(repoDir, "src", "target.ts");
    const resB = await workerB.send({
      action: "tool_call",
      toolName: "edit",
      input: { path: absTarget, edits: [{ oldText: "1", newText: "3" }] },
    });
    assert.equal(resB.blocked, true);
    assert.match(String(resB.reason), /terminal-alpha/);
    assert.match(String(resB.reason), new RegExp(`PID ${workerA.pid}`));
    assert.match(String(resB.reason), /branch feat\/shared-tree/);
    assert.match(String(resB.reason), /TTL remaining/);

    // Session B's check_file_leases tool sees Session A's live lease
    const checkB = (await workerB.send({
      action: "check_leases",
      paths: ["./src/target.ts"],
    })) as { result: { details: { hasConflicts: boolean; checkedPaths: Array<{ lease: { pid: number } }> } } };
    assert.equal(checkB.result.details.hasConflicts, true);
    assert.equal(checkB.result.details.checkedPaths[0]?.lease.pid, workerA.pid);

    // 3. Simultaneous race on `./src/race.ts` vs `<abs>/src/race.ts`: exactly one wins, one blocks!
    const [raceA, raceB] = await Promise.all([
      workerA.send({
        action: "tool_call",
        toolName: "write",
        input: { path: "./src/race.ts", content: "A" },
      }),
      workerB.send({
        action: "tool_call",
        toolName: "write",
        input: { path: path.join(repoDir, "src", "race.ts"), content: "B" },
      }),
    ]);
    const blockedCount = Number(raceA.blocked) + Number(raceB.blocked);
    assert.equal(blockedCount, 1, `Expected exactly 1 winner and 1 blocked, got A=${raceA.blocked} B=${raceB.blocked}`);

    // 4. Dead-PID crash (SIGKILL without shutdown) -> automatically reclaimed with zero deadlock!
    const workerC = await spawnWorker({
      sessionId: "sess-real-c",
      sessionName: "terminal-crasher",
      cwd: repoDir,
      baseDir,
      ttlSeconds: 120,
    });
    workers.push(workerC);
    await workerC.send({ action: "start" });

    const resC = await workerC.send({
      action: "tool_call",
      toolName: "write",
      input: { path: "./src/crash.ts", content: "from C" },
    });
    assert.equal(resC.blocked, false);

    // Hard-kill Worker C with SIGKILL so session_shutdown cannot execute
    await workerC.killHard();

    // Verify stale lease file still exists on disk right after SIGKILL
    const { key: crashKey } = store.normalize("./src/crash.ts", repoDir);
    assert.equal(fs.existsSync(path.join(store.storeDir, `${crashKey}.lease.json`)), true);

    // Worker B immediately reclaims `./src/crash.ts` via absolute path without deadlock!
    const reclaimB = await workerB.send({
      action: "tool_call",
      toolName: "edit",
      input: { path: path.join(repoDir, "src", "crash.ts"), edits: [] },
    });
    assert.equal(reclaimB.blocked, false);
    assert.equal(store.inspectPath("./src/crash.ts", repoDir)?.pid, workerB.pid);

    // 5. Expired-TTL lease (live PID!) -> automatically reclaimed after TTL lapses
    const ttlFile = path.join(repoDir, "src", "ttl-expire.ts");
    fs.writeFileSync(ttlFile, "export const ttl = 1;\n", "utf8");
    const shortLease = store.acquireLease({
      rawPath: "./src/ttl-expire.ts",
      cwd: repoDir,
      owner: { pid: workerA.pid, sessionId: "sess-real-a", sessionName: "terminal-alpha", branch: "feat/shared-tree" },
      tool: "edit",
      ttlMs: 80,
    });
    assert.equal(shortLease.status, "acquired");
    await new Promise((r) => setTimeout(r, 130));

    const reclaimExpiredB = await workerB.send({
      action: "tool_call",
      toolName: "write",
      input: { path: ttlFile, content: "reclaimed" },
    });
    assert.equal(reclaimExpiredB.blocked, false);
    assert.equal(store.inspectPath(ttlFile, repoDir)?.pid, workerB.pid);

    // 6. Session A shuts down -> its lease on `./src/target.ts` vanishes, so Session B now succeeds!
    await workerA.send({ action: "shutdown" });
    const retryB = await workerB.send({
      action: "tool_call",
      toolName: "edit",
      input: { path: absTarget, edits: [{ oldText: "1", newText: "3" }] },
    });
    assert.equal(retryB.blocked, false);

    // 7. Session B shuts down -> ZERO lingering lease files and zero repo pollution!
    await workerB.send({ action: "shutdown" });
    assert.equal(
      fs.existsSync(store.storeDir),
      false,
      `Expected lease store dir to be empty and pruned after all sessions shut down: ${store.storeDir}`,
    );

    // Verify repo itself has zero lease pollution
    const repoEntries = fs.readdirSync(repoDir);
    assert.equal(repoEntries.includes("pi-no-clobber"), false);
    assert.equal(fs.existsSync(path.join(repoDir, ".git", "pi-no-clobber")), false);
  } finally {
    await Promise.all(workers.map((w) => w.killHard()));
    cleanup();
  }
});
