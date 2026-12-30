import { execFileSync } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let hooksInstalled = false;

function findGlobalPiNodeModules(): string | null {
  try {
    const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
    if (!piBin) return null;
    const realPi = fs.realpathSync(piBin);
    // e.g. .../@earendil-works/pi-coding-agent/dist/cli.js
    const pkgDir = path.resolve(path.dirname(realPi), "..");
    const nodeModulesDir = path.resolve(pkgDir, "..", "..");
    if (fs.existsSync(path.join(nodeModulesDir, "@earendil-works", "pi-coding-agent"))) {
      return nodeModulesDir;
    }
  } catch {
    // pi CLI not installed globally; fall back to minimal host stubs in unit tests.
  }
  return null;
}

/**
 * Resolve host-provided Pi peer packages (`@earendil-works/pi-coding-agent`, `typebox`)
 * when running `node --test` directly inside a zero-dependency package checkout.
 * Prefers the real installed Pi host packages when available and falls back to
 * minimal spec-compliant shims for environments without Pi installed.
 */
export function registerPiPeerResolver(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;

  const piNodeModules = findGlobalPiNodeModules();

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@earendil-works/pi-coding-agent") {
        if (piNodeModules) {
          const entry = path.join(piNodeModules, "@earendil-works", "pi-coding-agent", "dist", "index.js");
          if (fs.existsSync(entry)) {
            return { url: pathToFileURL(entry).href, shortCircuit: true };
          }
        }
        return { url: "pi-test-stub:pi-coding-agent", shortCircuit: true };
      }
      if (specifier === "typebox") {
        if (piNodeModules) {
          const pkgEntry = path.join(
            piNodeModules,
            "@earendil-works",
            "pi-coding-agent",
            "node_modules",
            "typebox",
            "build",
            "esm",
            "index.mjs",
          );
          if (fs.existsSync(pkgEntry)) {
            return { url: pathToFileURL(pkgEntry).href, shortCircuit: true };
          }
          const siblingEntry = path.join(piNodeModules, "typebox", "build", "esm", "index.mjs");
          if (fs.existsSync(siblingEntry)) {
            return { url: pathToFileURL(siblingEntry).href, shortCircuit: true };
          }
        }
        return { url: "pi-test-stub:typebox", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "pi-test-stub:pi-coding-agent") {
        return {
          format: "module",
          source: `export function isToolCallEventType(toolName, event) { return event.toolName === toolName; }\n`,
          shortCircuit: true,
        };
      }
      if (url === "pi-test-stub:typebox") {
        return {
          format: "module",
          source: [
            `export const Type = {`,
            `  Object: (properties, opts) => ({ type: "object", properties, ...opts }),`,
            `  Optional: (schema) => ({ ...schema, optional: true }),`,
            `  Array: (items, opts) => ({ type: "array", items, ...opts }),`,
            `  String: (opts) => ({ type: "string", ...opts }),`,
            `  Boolean: (opts) => ({ type: "boolean", ...opts }),`,
            `};`,
          ].join("\n"),
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}

export interface MockPiHarness {
  pi: Record<string, unknown>;
  handlers: Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>;
  tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> } & Record<string, unknown>>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }>;
  notifications: Array<{ message: string; type: string }>;
  statuses: Map<string, string | undefined>;
  confirmCalls: Array<{ title: string; message: string; opts?: unknown }>;
  createContext: (overrides?: {
    cwd?: string;
    hasUI?: boolean;
    mode?: "tui" | "rpc" | "json" | "print";
    sessionId?: string;
    sessionName?: string;
    confirmAnswer?: boolean;
  }) => Record<string, unknown>;
  emit: (eventName: string, event: unknown, ctx: Record<string, unknown>) => Promise<unknown>;
  setSessionName: (name: string) => void;
}

export function createMockPiHarness(initialSessionName = "test-session"): MockPiHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> } & Record<string, unknown>>();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }
  >();
  const notifications: Array<{ message: string; type: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const confirmCalls: Array<{ title: string; message: string; opts?: unknown }> = [];
  let sessionName = initialSessionName;

  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event);
        if (cur) {
          const idx = cur.indexOf(handler);
          if (idx >= 0) cur.splice(idx, 1);
        }
      };
    },
    registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(def.name, def);
    },
    registerCommand(
      name: string,
      opts: { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown },
    ) {
      commands.set(name, opts);
    },
    getSessionName() {
      return sessionName;
    },
    setSessionName(name: string) {
      sessionName = name;
    },
  };

  const createContext = (
    overrides: {
      cwd?: string;
      hasUI?: boolean;
      mode?: "tui" | "rpc" | "json" | "print";
      sessionId?: string;
      sessionName?: string;
      confirmAnswer?: boolean;
    } = {},
  ): Record<string, unknown> => {
    const sid = overrides.sessionId ?? "session-default";
    const sname = overrides.sessionName ?? sessionName;
    return {
      cwd: overrides.cwd ?? process.cwd(),
      hasUI: overrides.hasUI ?? false,
      mode: overrides.mode ?? (overrides.hasUI ? "tui" : "print"),
      signal: undefined,
      sessionManager: {
        getSessionId: () => sid,
        getSessionName: () => sname,
      },
      ui: {
        notify(message: string, type = "info") {
          notifications.push({ message, type });
        },
        setStatus(key: string, text: string | undefined) {
          statuses.set(key, text);
        },
        async confirm(title: string, message: string, opts?: unknown) {
          confirmCalls.push({ title, message, opts });
          return overrides.confirmAnswer ?? false;
        },
      },
    };
  };

  const emit = async (eventName: string, event: unknown, ctx: Record<string, unknown>): Promise<unknown> => {
    const list = handlers.get(eventName) ?? [];
    let lastResult: unknown;
    for (const fn of list) {
      const res = await fn(event, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  };

  return {
    pi,
    handlers,
    tools,
    commands,
    notifications,
    statuses,
    confirmCalls,
    createContext,
    emit,
    setSessionName(name: string) {
      sessionName = name;
    },
  };
}

export const EXTENSION_MODULE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src",
  "extension.ts",
);
