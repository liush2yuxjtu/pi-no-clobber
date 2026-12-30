import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LeaseStore } from "../src/lease-store.ts";
import { createMockPiHarness, EXTENSION_MODULE_PATH, registerPiPeerResolver } from "./helpers/mock-pi.ts";

registerPiPeerResolver();

const { createNoClobberExtension } = (await import(EXTENSION_MODULE_PATH)) as {
  createNoClobberExtension: (opts?: Record<string, unknown>) => (pi: unknown) => void;
};

function setupTempRepo(): { root: string; repoDir: string; baseDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nc-ext-"));
  const repoDir = path.join(root, "repo");
  const baseDir = path.join(root, "leases");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/feat/guard\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "b.ts"), "export const b = 2;\n", "utf8");
  return {
    root,
    repoDir,
    baseDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("extension registers /lanes command and check_file_leases tool, guards collisions, supports UI confirm override, and cleans up on shutdown", async () => {
  const { repoDir, baseDir, cleanup } = setupTempRepo();
  try {
    const extStore = new LeaseStore(repoDir, { baseDir });

    // Session A acquires a lease on ./src/a.ts via extension
    const harnessA = createMockPiHarness("alpha-term");
    createNoClobberExtension({ storeOptions: { baseDir } })(harnessA.pi);
    const ctxA = harnessA.createContext({ cwd: repoDir, hasUI: true, sessionId: "sess-alpha", sessionName: "alpha-term" });

    assert.ok(harnessA.commands.has("lanes"));
    assert.ok(harnessA.tools.has("check_file_leases"));

    await harnessA.emit("session_start", { type: "session_start", reason: "startup" }, ctxA);
    const allowWriteA = await harnessA.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "tc-1", toolName: "write", input: { path: "./src/a.ts", content: "new" } },
      ctxA,
    );
    assert.equal(allowWriteA, undefined);
    assert.equal(harnessA.statuses.get("pi-no-clobber"), "lanes: 1 leased");

    // Session B (headless) attempts to edit via absolute path -> blocked with rich details
    const harnessB = createMockPiHarness("beta-term");
    createNoClobberExtension({ storeOptions: { baseDir } })(harnessB.pi);
    const ctxBHeadless = harnessB.createContext({
      cwd: repoDir,
      hasUI: false,
      sessionId: "sess-beta",
      sessionName: "beta-term",
    });
    await harnessB.emit("session_start", { type: "session_start", reason: "startup" }, ctxBHeadless);

    const blockB = (await harnessB.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "tc-2",
        toolName: "edit",
        input: { path: path.join(repoDir, "src", "a.ts"), edits: [] },
      },
      ctxBHeadless,
    )) as { block?: boolean; reason?: string };

    assert.equal(blockB?.block, true);
    assert.match(blockB?.reason ?? "", /alpha-term/);
    assert.match(blockB?.reason ?? "", new RegExp(`PID ${process.pid}`));
    assert.match(blockB?.reason ?? "", /branch feat\/guard/);
    assert.match(blockB?.reason ?? "", /TTL remaining/);

    // Multi-target bash command touching a free file and a locked file blocks and rolls back the free file
    const blockBashB = (await harnessB.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "tc-3",
        toolName: "bash",
        input: { command: "echo test | tee ./src/b.ts ./src/a.ts" },
      },
      ctxBHeadless,
    )) as { block?: boolean; reason?: string };
    assert.equal(blockBashB?.block, true);
    assert.equal(extStore.inspectPath("./src/b.ts", repoDir), null);

    // check_file_leases tool reports CONFLICT on ./src/a.ts and free on ./src/b.ts
    const checkToolB = harnessB.tools.get("check_file_leases")!;
    const checkRes = (await checkToolB.execute(
      "tc-4",
      { paths: ["./src/a.ts", "./src/b.ts"], includeSelf: true },
      undefined,
      undefined,
      ctxBHeadless,
    )) as { content: Array<{ text: string }>; details: { hasConflicts: boolean; checkedPaths: Array<{ status: string }> } };
    assert.equal(checkRes.details.hasConflicts, true);
    assert.equal(checkRes.details.checkedPaths[0]?.status, "leased_by_sibling");
    assert.equal(checkRes.details.checkedPaths[1]?.status, "free");
    assert.match(checkRes.content[0]!.text, /\[CONFLICT\] src\/a\.ts/);

    // Interactive UI confirm decline -> still blocked
    const ctxBDecline = harnessB.createContext({
      cwd: repoDir,
      hasUI: true,
      sessionId: "sess-beta",
      sessionName: "beta-term",
      confirmAnswer: false,
    });
    const declined = (await harnessB.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "tc-5", toolName: "edit", input: { path: "./src/a.ts", edits: [] } },
      ctxBDecline,
    )) as { block?: boolean };
    assert.equal(declined?.block, true);
    assert.equal(harnessB.confirmCalls.length, 1);

    // Interactive UI confirm approve -> steals lease and allows
    const ctxBApprove = harnessB.createContext({
      cwd: repoDir,
      hasUI: true,
      sessionId: "sess-beta",
      sessionName: "beta-term",
      confirmAnswer: true,
    });
    const approved = await harnessB.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "tc-6", toolName: "edit", input: { path: "./src/a.ts", edits: [] } },
      ctxBApprove,
    );
    assert.equal(approved, undefined);
    const stolenLease = extStore.inspectPath("./src/a.ts", repoDir);
    assert.equal(stolenLease?.sessionId, "sess-beta");

    // /lanes commands: ttl, status, list, release, force-unlock, bash off, completions
    const lanesB = harnessB.commands.get("lanes")!;
    await lanesB.handler("ttl 90", ctxBApprove);
    assert.equal(extStore.inspectPath("./src/a.ts", repoDir)?.ttlMs, 90_000);

    const completions = lanesB.getArgumentCompletions?.("re") as Array<{ value: string }>;
    assert.ok(completions.some((c) => c.value === "release"));

    await lanesB.handler("status", ctxBApprove);
    await lanesB.handler("list", ctxBApprove);
    await lanesB.handler("release ./src/a.ts", ctxBApprove);
    assert.equal(extStore.inspectPath("./src/a.ts", repoDir), null);

    // Shutdown cleans everything with zero lingering files
    await harnessA.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxA);
    await harnessB.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxBApprove);
    assert.equal(fs.existsSync(extStore.storeDir), false);
  } finally {
    cleanup();
  }
});
