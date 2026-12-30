import crypto from "node:crypto";
import {
  type ExtensionAPI,
  type ExtensionContext,
  isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { extractBashWriteTargets } from "./bash-targets.ts";
import {
  DEFAULT_TTL_SECONDS,
  formatRemainingSeconds,
  type LeaseOwner,
  type LeaseRecord,
  LeaseStore,
  type LeaseStoreOptions,
  type LeaseView,
  MAX_TTL_SECONDS,
  MIN_TTL_SECONDS,
} from "./lease-store.ts";
import { detectGitBranch } from "./path-normalize.ts";

const STATUS_KEY = "pi-no-clobber";
const DEFAULT_CONFIRM_TIMEOUT_MS = 30_000;

export const checkFileLeasesSchema = Type.Object({
  paths: Type.Optional(
    Type.Array(
      Type.String({
        description: "Optional relative or absolute file paths to check for active leases.",
      }),
    ),
  ),
  includeSelf: Type.Optional(
    Type.Boolean({
      description: "Include leases owned by this Pi session in the report (default: true).",
    }),
  ),
});

export type CheckFileLeasesInput = Static<typeof checkFileLeasesSchema>;

export interface NoClobberExtensionOptions {
  storeOptions?: LeaseStoreOptions;
  defaultTtlSeconds?: number;
  bashGuardEnabled?: boolean;
  confirmTimeoutMs?: number;
  disableInteractiveConfirm?: boolean;
}

function parseInitialTtlSeconds(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return clampTtlSeconds(Math.round(override));
  }
  const envVal = process.env.PI_NO_CLOBBER_TTL;
  if (envVal) {
    const parsed = Number.parseInt(envVal, 10);
    if (Number.isFinite(parsed)) {
      return clampTtlSeconds(parsed);
    }
  }
  return DEFAULT_TTL_SECONDS;
}

function parseInitialBashGuard(override?: boolean): boolean {
  if (typeof override === "boolean") return override;
  const envVal = process.env.PI_NO_CLOBBER_BASH_GUARD;
  if (envVal === "0" || envVal === "false" || envVal === "off") return false;
  return true;
}

function parseConfirmTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return override;
  }
  const envVal = process.env.PI_NO_CLOBBER_CONFIRM_TIMEOUT_MS;
  if (envVal) {
    const parsed = Number.parseInt(envVal, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_CONFIRM_TIMEOUT_MS;
}

function clampTtlSeconds(seconds: number): number {
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, seconds));
}

function parseCommandArgs(rawArgs: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < rawArgs.length) {
        current += rawArgs[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function shortSessionId(sessionId: string): string {
  return sessionId.length > 8 ? sessionId.slice(0, 8) : sessionId;
}

function formatHolderSummary(holder: LeaseRecord, remainingMs: number): string {
  const remaining = formatRemainingSeconds(remainingMs);
  return `${holder.sessionName} (PID ${holder.pid}, session ${shortSessionId(holder.sessionId)}, branch ${holder.branch}, tool ${holder.tool}, ${remaining} TTL remaining)`;
}

function formatLeaseLine(lease: LeaseView): string {
  const tag = lease.isSelf ? "[self]" : "[sibling]";
  const remaining = formatRemainingSeconds(lease.remainingMs);
  return `${tag} ${lease.displayPath} — ${lease.sessionName} (PID ${lease.pid}, branch ${lease.branch}, tool ${lease.tool}, ${remaining} left)`;
}

function buildCollisionReason(
  tool: string,
  displayPath: string,
  holder: LeaseRecord,
  remainingMs: number,
): string {
  const remaining = formatRemainingSeconds(remainingMs);
  return [
    `Blocked ${tool} on "${displayPath}": active file lease held by another Pi session.`,
    `Holder: ${formatHolderSummary(holder, remainingMs)}.`,
    `Expires: ${new Date(holder.expiresAt).toISOString()} (${remaining} remaining).`,
    `Next steps: call check_file_leases to see sibling sessions, wait ${remaining} for TTL expiry, coordinate with PID ${holder.pid}, or run /lanes force-unlock "${displayPath}".`,
  ].join("\n");
}

export function createNoClobberExtension(options: NoClobberExtensionOptions = {}) {
  return function noClobberExtension(pi: ExtensionAPI): void {
    const fallbackSessionId = crypto.randomUUID();
    let ttlSeconds = parseInitialTtlSeconds(options.defaultTtlSeconds);
    let bashGuardEnabled = parseInitialBashGuard(options.bashGuardEnabled);
    const confirmTimeoutMs = parseConfirmTimeoutMs(options.confirmTimeoutMs);
    const disableConfirm =
      options.disableInteractiveConfirm ?? process.env.PI_NO_CLOBBER_NO_CONFIRM === "1";

    let store: LeaseStore | null = null;
    let currentCwd = process.cwd();
    let sessionId = fallbackSessionId;
    let sessionName = `pid-${process.pid}`;
    let exitHookRegistered = false;
    let lastStatusText: string | undefined;
    const ownedKeys = new Set<string>();

    const getOwner = (cwd: string): LeaseOwner => {
      const resolvedStore = ensureStore(cwd);
      const branch = detectGitBranch(resolvedStore.repoRoot);
      const liveName = pi.getSessionName()?.trim();
      if (liveName) {
        sessionName = liveName;
      }
      return {
        pid: process.pid,
        sessionId,
        sessionName,
        branch,
      };
    };

    const ensureStore = (cwd: string): LeaseStore => {
      if (!store || currentCwd !== cwd) {
        currentCwd = cwd;
        store = new LeaseStore(cwd, options.storeOptions);
      }
      return store;
    };

    const syncSessionIdentity = (ctx: ExtensionContext): LeaseStore => {
      const resolvedStore = ensureStore(ctx.cwd);
      const managerSessionId = ctx.sessionManager?.getSessionId?.();
      if (managerSessionId) {
        sessionId = managerSessionId;
      }
      const managerName = pi.getSessionName() ?? ctx.sessionManager?.getSessionName?.();
      sessionName = managerName?.trim() || `pid-${process.pid}`;
      return resolvedStore;
    };

    const onProcessExit = (): void => {
      if (!store) return;
      try {
        store.releaseAllForSession({ pid: process.pid, sessionId });
      } catch {
        // Best-effort cleanup on process exit.
      }
    };

    const ensureExitHook = (): void => {
      if (exitHookRegistered) return;
      exitHookRegistered = true;
      process.once("exit", onProcessExit);
    };

    const removeExitHook = (): void => {
      if (!exitHookRegistered) return;
      exitHookRegistered = false;
      process.off("exit", onProcessExit);
    };

    const setStatusIfChanged = (ctx: ExtensionContext, nextText: string | undefined): void => {
      if (!ctx.hasUI) return;
      if (nextText === lastStatusText) return;
      lastStatusText = nextText;
      ctx.ui.setStatus(STATUS_KEY, nextText);
    };

    const updateStatus = (ctx: ExtensionContext): void => {
      if (!ctx.hasUI) return;
      const activeStore = ensureStore(ctx.cwd);
      const { leases } = activeStore.listLeases({
        self: { pid: process.pid, sessionId },
        sweepStale: true,
      });
      const selfCount = leases.filter((l) => l.isSelf).length;
      const siblingCount = leases.length - selfCount;

      if (selfCount === 0 && siblingCount === 0) {
        setStatusIfChanged(ctx, undefined);
        return;
      }
      const parts: string[] = [];
      if (selfCount > 0) parts.push(`${selfCount} leased`);
      if (siblingCount > 0) parts.push(`${siblingCount} sibling`);
      setStatusIfChanged(ctx, `lanes: ${parts.join(", ")}`);
    };

    const cleanupSession = (ctx?: ExtensionContext): void => {
      removeExitHook();
      if (store) {
        store.releaseAllForSession({ pid: process.pid, sessionId });
      }
      ownedKeys.clear();
      if (ctx) {
        setStatusIfChanged(ctx, undefined);
      } else {
        lastStatusText = undefined;
      }
    };

    // Lifecycle hooks
    pi.on("session_start", async (_event, ctx) => {
      const activeStore = syncSessionIdentity(ctx);
      ensureExitHook();
      activeStore.listLeases({ self: { pid: process.pid, sessionId }, sweepStale: true });
      updateStatus(ctx);
    });

    pi.on("session_info_changed", async (event, ctx) => {
      const activeStore = syncSessionIdentity(ctx);
      sessionName = event.name?.trim() || `pid-${process.pid}`;
      activeStore.updateSessionLeases(getOwner(ctx.cwd), ttlSeconds * 1000);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
      cleanupSession(ctx);
    });

    // Active collision guard on write, edit, and optional bash write targets
    pi.on("tool_call", async (event, ctx) => {
      let tool: "write" | "edit" | "bash" | null = null;
      let targetPaths: string[] = [];

      if (isToolCallEventType("write", event)) {
        tool = "write";
        if (typeof event.input.path === "string" && event.input.path.trim().length > 0) {
          targetPaths = [event.input.path];
        }
      } else if (isToolCallEventType("edit", event)) {
        tool = "edit";
        if (typeof event.input.path === "string" && event.input.path.trim().length > 0) {
          targetPaths = [event.input.path];
        }
      } else if (bashGuardEnabled && isToolCallEventType("bash", event)) {
        tool = "bash";
        if (typeof event.input.command === "string") {
          targetPaths = extractBashWriteTargets(event.input.command);
        }
      }

      if (!tool || targetPaths.length === 0) {
        return undefined;
      }

      const activeStore = syncSessionIdentity(ctx);
      ensureExitHook();
      const owner = getOwner(ctx.cwd);
      const ttlMs = ttlSeconds * 1000;

      // Track paths newly acquired during this single tool_call so we can roll them
      // back cleanly if a later target in a multi-target bash command is blocked.
      const newlyAcquiredInCall: Array<{ rawPath: string; key: string }> = [];

      const rollbackNew = (): void => {
        for (const item of newlyAcquiredInCall) {
          activeStore.releaseLease(item.rawPath, ctx.cwd, owner);
          ownedKeys.delete(item.key);
        }
      };

      for (const rawPath of targetPaths) {
        const { displayPath, key } = activeStore.normalize(rawPath, ctx.cwd);
        const alreadyOwned = ownedKeys.has(key);
        const result = activeStore.acquireLease({
          rawPath,
          cwd: ctx.cwd,
          owner,
          tool,
          ttlMs,
        });

        if (result.status === "acquired" || result.status === "renewed") {
          ownedKeys.add(result.lease.key);
          if (!alreadyOwned && result.status === "acquired") {
            newlyAcquiredInCall.push({ rawPath, key: result.lease.key });
          }
          continue;
        }

        if (result.status === "conflict") {
          const reason = buildCollisionReason(tool, displayPath, result.holder, result.remainingMs);

          if (ctx.hasUI && !disableConfirm) {
            const confirmMsg = [
              `Path: ${displayPath}`,
              `Held by: ${formatHolderSummary(result.holder, result.remainingMs)}`,
              `Override this lease and proceed with ${tool}?`,
            ].join("\n");

            let approved = false;
            try {
              approved = await ctx.ui.confirm("File Lease Collision — Override?", confirmMsg, {
                timeout: confirmTimeoutMs,
                signal: ctx.signal,
              });
            } catch {
              approved = false;
            }

            if (approved) {
              const stolen = activeStore.acquireLease({
                rawPath,
                cwd: ctx.cwd,
                owner,
                tool,
                ttlMs,
                force: true,
              });
              if (stolen.status === "stolen" || stolen.status === "acquired" || stolen.status === "renewed") {
                ownedKeys.add(stolen.lease.key);
                if (!alreadyOwned) {
                  newlyAcquiredInCall.push({ rawPath, key: stolen.lease.key });
                }
                ctx.ui.notify(
                  `Override granted: claimed lease on ${displayPath} (previous PID ${result.holder.pid}).`,
                  "warning",
                );
                continue;
              }
            }
          }

          rollbackNew();
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Blocked ${tool} on ${displayPath}: held by ${result.holder.sessionName} (PID ${result.holder.pid}, ${formatRemainingSeconds(result.remainingMs)} left).`,
              "warning",
            );
          }
          updateStatus(ctx);
          return { block: true, reason };
        }
      }

      updateStatus(ctx);
      return undefined;
    });

    // Auto-renew owned leases after each completed write/edit/bash call
    pi.on("tool_result", async (event, ctx) => {
      if (event.isError) return undefined;
      if (event.toolName !== "write" && event.toolName !== "edit" && event.toolName !== "bash") {
        return undefined;
      }

      const activeStore = syncSessionIdentity(ctx);
      const owner = getOwner(ctx.cwd);
      const ttlMs = ttlSeconds * 1000;

      const paths: string[] = [];
      if (
        (event.toolName === "write" || event.toolName === "edit") &&
        typeof event.input?.path === "string"
      ) {
        paths.push(event.input.path);
      } else if (
        bashGuardEnabled &&
        event.toolName === "bash" &&
        typeof event.input?.command === "string"
      ) {
        paths.push(...extractBashWriteTargets(event.input.command));
      }

      for (const rawPath of paths) {
        activeStore.renewLease({ rawPath, cwd: ctx.cwd, owner, ttlMs });
      }
      updateStatus(ctx);
      return undefined;
    });

    // Custom LLM tool: check_file_leases
    pi.registerTool({
      name: "check_file_leases",
      label: "Check File Leases",
      description:
        "Inspect active cross-terminal file edit leases in this repository before editing files. Detects sibling Pi terminals holding live leases on normalized paths, including PID, session name, Git branch, and remaining TTL.",
      promptSnippet: "Inspect active file edit leases held by sibling Pi terminals before editing shared files",
      promptGuidelines: [
        "Use check_file_leases before editing shared files when multiple Pi sessions may be running in the same repository.",
      ],
      parameters: checkFileLeasesSchema,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const activeStore = syncSessionIdentity(ctx);
        const owner = getOwner(ctx.cwd);
        const includeSelf = params.includeSelf ?? true;
        const { leases, sweptStale } = activeStore.listLeases({
          self: owner,
          sweepStale: true,
        });

        const visibleLeases = includeSelf ? leases : leases.filter((l) => !l.isSelf);
        const checkedPaths: Array<{
          requested: string;
          normalizedPath: string;
          displayPath: string;
          status: "free" | "owned_by_self" | "leased_by_sibling";
          lease: LeaseView | null;
        }> = [];

        if (params.paths && params.paths.length > 0) {
          for (const rawPath of params.paths) {
            const { normalizedPath, displayPath } = activeStore.normalize(rawPath, ctx.cwd);
            const active = activeStore.inspectPath(rawPath, ctx.cwd, owner);
            const status = !active
              ? "free"
              : active.isSelf
                ? "owned_by_self"
                : "leased_by_sibling";
            checkedPaths.push({
              requested: rawPath,
              normalizedPath,
              displayPath,
              status,
              lease: active,
            });
          }
        }

        const siblingConflicts = checkedPaths.filter((item) => item.status === "leased_by_sibling");
        const lines: string[] = [
          `Repository: ${activeStore.repoRoot} (branch: ${owner.branch ?? "unknown"})`,
          `This session: ${owner.sessionName} (PID ${owner.pid}, session ${shortSessionId(owner.sessionId)}, TTL ${ttlSeconds}s)`,
        ];

        if (checkedPaths.length > 0) {
          lines.push("", "Requested paths:");
          for (const item of checkedPaths) {
            if (item.status === "free") {
              lines.push(`- [free] ${item.displayPath}`);
            } else if (item.status === "owned_by_self" && item.lease) {
              lines.push(`- [self] ${item.displayPath} (${formatRemainingSeconds(item.lease.remainingMs)} TTL remaining)`);
            } else if (item.lease) {
              lines.push(
                `- [CONFLICT] ${item.displayPath} — held by ${formatHolderSummary(item.lease, item.lease.remainingMs)}`,
              );
            }
          }
        }

        lines.push("", `Active repository leases (${visibleLeases.length}):`);
        if (visibleLeases.length === 0) {
          lines.push("- None");
        } else {
          for (const lease of visibleLeases) {
            lines.push(`- ${formatLeaseLine(lease)}`);
          }
        }

        if (sweptStale > 0) {
          lines.push("", `Cleaned ${sweptStale} expired or dead-PID lease(s).`);
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            repoRoot: activeStore.repoRoot,
            storeDir: activeStore.storeDir,
            self: {
              pid: owner.pid,
              sessionId: owner.sessionId,
              sessionName: owner.sessionName,
              branch: owner.branch ?? "unknown",
              ttlSeconds,
            },
            activeLeases: visibleLeases,
            checkedPaths,
            hasConflicts: siblingConflicts.length > 0,
            sweptStale,
          },
        };
      },
    });

    // Slash command: /lanes
    pi.registerCommand("lanes", {
      description:
        "Manage cross-terminal TTL file leases (status | list | release [path] | force-unlock <path> | ttl <sec> | bash <on|off>)",
      getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
        const trimmedStart = prefix.trimStart();
        const subcommands: AutocompleteItem[] = [
          { value: "status", label: "status", description: "Show session lease status" },
          { value: "list", label: "list", description: "List all active repository leases" },
          { value: "release", label: "release", description: "Release all owned leases or one path" },
          { value: "force-unlock", label: "force-unlock", description: "Forcibly unlock a path held by any session" },
          { value: "ttl", label: "ttl", description: "Set lease TTL in seconds (5-3600)" },
          { value: "bash", label: "bash", description: "Toggle bash redirect guard (on|off)" },
        ];

        if (!trimmedStart.includes(" ")) {
          const filtered = subcommands.filter((item) => item.value.startsWith(trimmedStart));
          return filtered.length > 0 ? filtered : null;
        }

        const firstSpace = trimmedStart.indexOf(" ");
        const sub = trimmedStart.slice(0, firstSpace).toLowerCase();
        const rest = trimmedStart.slice(firstSpace + 1).trimStart();

        if (sub === "bash") {
          const items = ["on", "off"]
            .filter((opt) => opt.startsWith(rest))
            .map((opt) => ({ value: `bash ${opt}`, label: opt }));
          return items.length > 0 ? items : null;
        }

        if (sub === "ttl") {
          const items = ["30", "60", "120", "300", "600"]
            .filter((sec) => sec.startsWith(rest))
            .map((sec) => ({ value: `ttl ${sec}`, label: `${sec}s` }));
          return items.length > 0 ? items : null;
        }

        if ((sub === "release" || sub === "force-unlock") && store) {
          const { leases } = store.listLeases({ self: { pid: process.pid, sessionId }, sweepStale: false });
          const candidates = sub === "release" ? leases.filter((l) => l.isSelf) : leases;
          const items = candidates
            .filter((l) => l.displayPath.startsWith(rest))
            .map((l) => ({
              value: `${sub} ${l.displayPath}`,
              label: l.displayPath,
              description: `PID ${l.pid} · ${formatRemainingSeconds(l.remainingMs)} left`,
            }));
          return items.length > 0 ? items : null;
        }

        return null;
      },
      handler: async (rawArgs, ctx) => {
        const activeStore = syncSessionIdentity(ctx);
        const owner = getOwner(ctx.cwd);
        const args = parseCommandArgs(rawArgs ?? "");
        const sub = (args[0] ?? "status").toLowerCase();

        const report = (text: string, level: "info" | "warning" | "error" = "info"): void => {
          if (ctx.hasUI) {
            ctx.ui.notify(text, level);
          } else {
            console.log(text);
          }
        };

        if (sub === "status") {
          const { leases, sweptStale } = activeStore.listLeases({ self: owner, sweepStale: true });
          const selfLeases = leases.filter((l) => l.isSelf);
          const siblingLeases = leases.filter((l) => !l.isSelf);
          const lines = [
            `pi-no-clobber status`,
            `Session: ${owner.sessionName} (PID ${owner.pid}, id ${shortSessionId(owner.sessionId)}, branch ${owner.branch})`,
            `Repo: ${activeStore.repoRoot}`,
            `Store: ${activeStore.storeDir}`,
            `Settings: TTL=${ttlSeconds}s, bashGuard=${bashGuardEnabled ? "on" : "off"}`,
            `Leases: ${selfLeases.length} owned by this session, ${siblingLeases.length} held by sibling sessions${sweptStale > 0 ? ` (${sweptStale} stale swept)` : ""}`,
          ];
          if (siblingLeases.length > 0) {
            lines.push("Sibling active files:");
            for (const lease of siblingLeases) {
              lines.push(`  ${formatLeaseLine(lease)}`);
            }
          }
          updateStatus(ctx);
          report(lines.join("\n"), "info");
          return;
        }

        if (sub === "list") {
          const { leases, sweptStale } = activeStore.listLeases({ self: owner, sweepStale: true });
          if (leases.length === 0) {
            updateStatus(ctx);
            report(
              `No active file leases in ${activeStore.repoRoot}.${sweptStale > 0 ? ` (Cleaned ${sweptStale} stale lease(s).)` : ""}`,
              "info",
            );
            return;
          }
          const lines = [`Active leases in ${activeStore.repoRoot} (${leases.length}):`];
          for (const lease of leases) {
            lines.push(`  ${formatLeaseLine(lease)}`);
          }
          if (sweptStale > 0) {
            lines.push(`Cleaned ${sweptStale} stale lease(s).`);
          }
          updateStatus(ctx);
          report(lines.join("\n"), "info");
          return;
        }

        if (sub === "release") {
          const targetPath = args[1];
          if (!targetPath) {
            const { released, sweptStale } = activeStore.releaseAllForSession(owner);
            ownedKeys.clear();
            updateStatus(ctx);
            if (released.length === 0) {
              report(
                `No owned leases to release.${sweptStale > 0 ? ` (Cleaned ${sweptStale} stale lease(s).)` : ""}`,
                "info",
              );
              return;
            }
            const releasedNames = released.map((r) => r.displayPath).join(", ");
            report(`Released ${released.length} owned lease(s): ${releasedNames}`, "info");
            return;
          }

          const res = activeStore.releaseLease(targetPath, ctx.cwd, owner);
          if (res.status === "released") {
            ownedKeys.delete(res.lease.key);
            updateStatus(ctx);
            report(`Released lease on ${res.lease.displayPath}.`, "info");
            return;
          }
          if (res.status === "not_owner") {
            report(
              `Cannot release ${res.holder.displayPath}: held by ${res.holder.sessionName} (PID ${res.holder.pid}). Use /lanes force-unlock "${res.holder.displayPath}" to override.`,
              "warning",
            );
            return;
          }
          report(`No active lease found for ${targetPath}.`, "info");
          return;
        }

        if (sub === "force-unlock") {
          const targetPath = args[1];
          if (!targetPath) {
            report("Usage: /lanes force-unlock <path>", "warning");
            return;
          }
          const removed = activeStore.forceUnlock(targetPath, ctx.cwd);
          if (!removed) {
            report(`No lease file existed for ${targetPath}.`, "info");
            return;
          }
          ownedKeys.delete(removed.key);
          updateStatus(ctx);
          report(
            `Force-unlocked ${removed.displayPath} (was held by ${removed.sessionName}, PID ${removed.pid}, branch ${removed.branch}).`,
            "warning",
          );
          return;
        }

        if (sub === "ttl") {
          const rawSec = args[1];
          if (!rawSec) {
            report(`Current lease TTL: ${ttlSeconds}s. Usage: /lanes ttl <${MIN_TTL_SECONDS}-${MAX_TTL_SECONDS}>`, "info");
            return;
          }
          const parsed = Number.parseInt(rawSec, 10);
          if (!Number.isFinite(parsed) || String(parsed) !== rawSec || parsed < MIN_TTL_SECONDS || parsed > MAX_TTL_SECONDS) {
            report(`Invalid TTL "${rawSec}". Provide an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS} seconds.`, "error");
            return;
          }
          ttlSeconds = parsed;
          const renewedCount = activeStore.updateSessionLeases(owner, ttlSeconds * 1000);
          report(
            `Lease TTL set to ${ttlSeconds}s.${renewedCount > 0 ? ` Renewed ${renewedCount} active owned lease(s).` : ""}`,
            "info",
          );
          return;
        }

        if (sub === "bash") {
          const mode = (args[1] ?? "").toLowerCase();
          if (mode === "on" || mode === "true" || mode === "1") {
            bashGuardEnabled = true;
            report("Bash write/redirect collision guard: ON.", "info");
            return;
          }
          if (mode === "off" || mode === "false" || mode === "0") {
            bashGuardEnabled = false;
            report("Bash write/redirect collision guard: OFF.", "info");
            return;
          }
          report(`Bash guard is currently ${bashGuardEnabled ? "ON" : "OFF"}. Usage: /lanes bash <on|off>`, "info");
          return;
        }

        report(
          [
            "Usage: /lanes <subcommand>",
            "  status                 Show session info, TTL, and lease counts",
            "  list                   List all active leases in this repository",
            "  release [path]         Release all owned leases or a single owned path",
            "  force-unlock <path>    Forcibly unlock a path held by any session",
            `  ttl <sec>              Set lease TTL (${MIN_TTL_SECONDS}-${MAX_TTL_SECONDS}s, default ${DEFAULT_TTL_SECONDS}s)`,
            "  bash <on|off>          Toggle bash output redirection collision guard",
          ].join("\n"),
          "info",
        );
      },
    });
  };
}

export default createNoClobberExtension();
