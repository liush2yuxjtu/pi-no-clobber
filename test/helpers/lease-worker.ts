/**
 * Standalone OS-process worker representing an independent Pi terminal session.
 * Loads the real `src/extension.ts` factory and handles IPC commands from the
 * concurrency test harness (`start`, `tool_call`, `check_leases`, `lanes`, `shutdown`).
 */
import { createMockPiHarness, EXTENSION_MODULE_PATH, registerPiPeerResolver } from "./mock-pi.ts";

registerPiPeerResolver();

const { createNoClobberExtension } = (await import(EXTENSION_MODULE_PATH)) as {
  createNoClobberExtension: (opts?: Record<string, unknown>) => (pi: unknown) => void;
};

const sessionId = process.env.WORKER_SESSION_ID ?? `worker-${process.pid}`;
const sessionName = process.env.WORKER_SESSION_NAME ?? `term-${process.pid}`;
const cwd = process.env.WORKER_CWD ?? process.cwd();
const baseDir = process.env.PI_NO_CLOBBER_DIR;
const ttlSeconds = process.env.WORKER_TTL_SECONDS ? Number(process.env.WORKER_TTL_SECONDS) : 120;

const harness = createMockPiHarness(sessionName);
const factory = createNoClobberExtension({
  storeOptions: { baseDir },
  defaultTtlSeconds: ttlSeconds,
  disableInteractiveConfirm: true,
});
factory(harness.pi);

const ctx = harness.createContext({
  cwd,
  hasUI: false,
  mode: "print",
  sessionId,
  sessionName,
});

interface WorkerMessage {
  id: string;
  action: "start" | "tool_call" | "check_leases" | "lanes" | "shutdown";
  toolName?: "write" | "edit" | "bash";
  input?: Record<string, unknown>;
  paths?: string[];
  args?: string;
}

process.on("message", async (msg: WorkerMessage) => {
  try {
    if (msg.action === "start") {
      await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      process.send?.({ id: msg.id, ok: true, pid: process.pid, sessionId, sessionName });
      return;
    }

    if (msg.action === "tool_call") {
      const result = await harness.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: `tc-${msg.id}`,
          toolName: msg.toolName ?? "write",
          input: msg.input ?? {},
        },
        ctx,
      );
      process.send?.({
        id: msg.id,
        ok: true,
        pid: process.pid,
        blocked: Boolean((result as { block?: boolean } | undefined)?.block),
        reason: (result as { reason?: string } | undefined)?.reason ?? null,
      });
      return;
    }

    if (msg.action === "check_leases") {
      const tool = harness.tools.get("check_file_leases");
      if (!tool) throw new Error("check_file_leases tool not registered");
      const res = await tool.execute(
        `tc-${msg.id}`,
        { paths: msg.paths, includeSelf: true },
        undefined,
        undefined,
        ctx,
      );
      process.send?.({ id: msg.id, ok: true, pid: process.pid, result: res });
      return;
    }

    if (msg.action === "lanes") {
      const cmd = harness.commands.get("lanes");
      if (!cmd) throw new Error("/lanes command not registered");
      await cmd.handler(msg.args ?? "status", ctx);
      process.send?.({ id: msg.id, ok: true, pid: process.pid });
      return;
    }

    if (msg.action === "shutdown") {
      await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
      process.send?.({ id: msg.id, ok: true, pid: process.pid });
      process.exit(0);
    }

    process.send?.({ id: msg.id, ok: false, error: `Unknown action: ${String(msg.action)}` });
  } catch (err) {
    process.send?.({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

process.send?.({ type: "ready", pid: process.pid, sessionId, sessionName });
