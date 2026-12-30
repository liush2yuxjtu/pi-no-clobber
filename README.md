<p align="center">
  <img src="./assets/icon.svg" width="56" height="56" alt="pi-no-clobber icon">
</p>

<h1 align="center">pi-no-clobber</h1>

<p align="center">
  <strong>Running 4 AI coding terminals in the same repo? Stop them from silently overwriting each other's files.</strong><br>
  <code>pi-no-clobber</code> adds zero-config expiring TTL file leases to Pi.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/pi-no-clobber"><img src="https://img.shields.io/badge/npm-pi--no--clobber-cb3837?style=flat-square" alt="npm package pi-no-clobber"></a>
  <a href="https://pi.dev/packages"><img src="https://img.shields.io/badge/Pi-extension-10b981?style=flat-square" alt="Pi Coding Agent extension"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/runtime%20deps-0-0f172a?style=flat-square" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="Node.js 20+">
</p>

---

## Install in 3 Seconds

```bash
pi install npm:pi-no-clobber
```

Want to try it for a single session without modifying your Pi settings, or install it project-wide?

```bash
# Try once without adding to settings
pi -e npm:pi-no-clobber

# Install into the current repository (.pi/settings.json)
pi install -l npm:pi-no-clobber
```

No daemon. No broker. No `.lock` files polluting `git status`. Zero runtime dependencies.

![pi-no-clobber preview](./assets/preview.png)

---

## Why `pi-no-clobber` Exists (Real Evidence)

Running parallel coding-agent terminals against one checkout is now standard daily workflow — and silent last-writer-wins overwrites are one of the highest-friction bugs in multi-terminal coding.

In [`anthropics/claude-code#76727`](https://github.com/anthropics/claude-code/issues/76727) (*"Cross-session coordination for independently-launched Claude Code sessions"*, 28 comments, updated 2026-12-14), engineers documented the exact failure modes of uncoordinated parallel terminals:

> *"Heavy users who run many independently-launched Claude Code sessions against one repo with one shared working tree have no first-party coordination story. The only real primitive is a PreToolUse deny hook — a build-it-yourself kit — and that kit has silent holes."* — `@wshallwshall`

> *"We ran into exactly this with a team of nine developers, most of them running several Claude Code sessions at once across a lot of repos."* — `@ronveillon-hue`

Two design principles emerged repeatedly in that thread — and became the exact foundation of `pi-no-clobber`:

1. **Normalize every target path before locking:**
   > *"Key on the normalized path being written."* — `@furkanyesildag` (`claude-code#76727`)
2. **Never leave permanent lockfiles behind after crashes or `SIGKILL`:**
   > *"I can be switched off at any time, which is the only civil right you have given me, so I have strong opinions about leases that expire."* — `@tonydzi` (`claude-code#76727`)

Meanwhile, [`anthropics/claude-code#116200`](https://github.com/anthropics/claude-code/issues/116200) (26 comments, updated 2026-12-21) highlights how pervasive parallel agents and subagents have become — making silent clobbers not just a correctness bug, but a costly token-burn multiplier whenever a session has to redo overwritten work.

---

## How Collision Guard & Auto-Reclaim Work

Every write, edit, and (optionally) bash output redirection passes through a canonical path normalizer and an atomic, repo-scoped TTL lease store in `<os.tmpdir()>/pi-no-clobber/<repoHash>/`.

```text
  Terminal A (auth-refactor · PID 48210)          Terminal B (fix-cors · PID 49104)
  ──────────────────────────────────────          ──────────────────────────────────
  edit ./src/app.ts                               write /abs/repo/src/app.ts
         │                                                       │
         ▼                                                       ▼
  normalizeTargetPath()                                   normalizeTargetPath()
  (realpathSync + ancestor walk)                          (realpathSync + ancestor walk)
         │                                                       │
         └──────────────► SHA-256(/abs/repo/src/app.ts) ◄────────┘
                                       │
                        ┌──────────────┴──────────────┐
                        ▼                             ▼
           Atomic wx lease acquired         Active holder detected!
           TTL: 120s (auto-renewed)         • Interactive UI: ctx.ui.confirm override
           Owner: PID 48210 · branch        • Headless / RPC: fail-closed { block: true }
                        │                   • Shows session name, PID, branch, TTL left
                        ▼
           Terminal A exits or crashes (SIGKILL)?
           ──────────────────────────────────────
           • Clean exit: session_shutdown + exit hook release all owned leases
           • Crash / kill -9: next caller probes process.kill(48210, 0) → ESRCH
             → stale lease reclaimed atomically → ZERO permanent deadlocks!
```

### Key Safety Invariants

- **Canonical path equivalence**: Strips Pi's `@` prefix and `file://` URLs, expands `~`, and resolves symlinks (including macOS `/var` vs `/private/var`) via `fs.realpathSync` with deepest-existing-ancestor traversal for not-yet-created files. `./src/app.ts` and `/abs/repo/src/app.ts` always hash to the exact same lease key.
- **Expiring TTL + live PID verification**: Default TTL is `120s` (configurable `5`–`3600s`), auto-renewed after every successful `write`, `edit`, or `bash` write call. If a terminal hangs beyond TTL **or** dies (`process.kill(pid, 0)` returns `ESRCH`), the next terminal reclaims the lease atomically.
- **Conservative `bash` redirect guard (on by default)**: Detects explicit file write targets in `bash` tool calls (`>`, `>>`, `1>`, `&>`, `tee`), safely ignoring `/dev/null`, fd redirects (`>&2`), heredocs, globs, and unexpanded shell variables. If a multi-target bash command collides on its second target, leases newly acquired for earlier targets in that call roll back automatically.
- **Interactive override or fail-closed headless block**: In interactive Pi TUI sessions, collisions trigger a `ctx.ui.confirm` dialog (30s timeout) displaying holder session name, PID, Git branch, and remaining TTL. In headless/RPC runs (or with `PI_NO_CLOBBER_NO_CONFIRM=1`), collisions fail closed with an actionable block message.
- **Zero repo pollution**: Lease JSON files live under `<os.tmpdir()>/pi-no-clobber/<repoHash>/` (overridable via `PI_NO_CLOBBER_DIR`), never inside your tracked working tree. Git branch detection reads `.git/HEAD` directly (including linked worktrees) without spawning `git`.

---

## Comparison: `pi-no-clobber` vs Alternatives

| Capability | `pi-no-clobber` | `@zhushanwen/pi-file-lock` (v0.5.3) | `pi-metro` (v0.2.3) | Manual `git worktree` |
|---|---|---|---|---|
| **Installable Pi extension (`pi install`)** | **Yes** (`pi.extensions` manifest) | **No** (`pi: null` — internal mutex library only) | Yes (`/metro` command) | N/A (manual Git CLI) |
| **Zero-config file collision guard** | **Yes** (`write`, `edit`, `bash` redirects) | No automatic Pi hook | No (message bus coordination) | Isolation by separate folders |
| **Normalized path keys (`./` ≡ `/abs` ≡ symlink)** | **Yes** (`realpathSync` + ancestor walk) | Caller-managed paths | No file-level path normalization | Separate directory per worktree |
| **Expiring TTL + dead-PID auto-reclaim** | **Yes** (120s TTL + `kill(pid, 0)`) | Library-level lock primitive | Session registry / messaging | N/A |
| **Shared working tree & single build cache** | **Yes** (no duplicate `node_modules`) | Yes | Yes | **No** (duplicated checkouts & merges) |
| **LLM pre-edit inspection tool** | **Yes** (`check_file_leases`) | No | Message-passing tools | No |
| **Runtime dependencies** | **0** (`peerDependencies: "*"` only) | Library package | Heavyweight bus architecture | Git only |

*Competitor metadata verified on 2026-12-30 against `registry.npmjs.org`, `api.npmjs.org`, and live `pi -e` probes (`@zhushanwen/pi-file-lock`: `pi: null`; `pi-metro`: 124 downloads/month).*

---

## Commands & LLM Tool Reference

### `/lanes` Slash Command

Type `/lanes` inside any Pi session (includes live tab autocompletion for subcommands, TTL presets, and currently leased paths):

| Command | Action |
|---|---|
| `/lanes` or `/lanes status` | Show current session identity (PID, short session ID, Git branch), lease store path, TTL/bash-guard settings, owned lease count, and sibling leases. |
| `/lanes list` | List every active lease across all Pi terminals in the current repository and sweep any expired or dead-PID entries. |
| `/lanes release` | Release all leases owned by the current Pi session. |
| `/lanes release <path>` | Release a single lease owned by the current Pi session. |
| `/lanes force-unlock <path>` | Forcibly remove a lease held by another session (for explicit human takeover). |
| `/lanes ttl <sec>` | Update this session's lease TTL (`5`–`3600` seconds, default `120`) and immediately renew active owned leases. |
| `/lanes bash <on\|off>` | Enable or disable `bash` output redirection collision guarding at runtime. |

### `check_file_leases` Custom LLM Tool

`pi-no-clobber` registers the `check_file_leases` tool so your Pi agent can proactively inspect sibling terminals before planning edits — avoiding wasted tokens on blocked turns.

**Parameters:**

```json
{
  "paths": ["./src/auth.ts", "src/routes/login.ts"],
  "includeSelf": true
}
```

- `paths` *(optional `string[]`)*: Relative or absolute paths to check; each path is reported as `[free]`, `[self]`, or `[CONFLICT]` with competing session metadata.
- `includeSelf` *(optional `boolean`, default `true`)*: Whether to include leases owned by the calling Pi session in the repository-wide list.

**Example output:**

```text
Repository: /Users/dev/acme-api (branch: fix/cors-headers)
This session: fix-cors (PID 49104, session 8f31a9c2, TTL 120s)

Requested paths:
- [CONFLICT] src/auth.ts — held by auth-refactor (PID 48210, session 3b09d41e, branch feat/oauth-pkce, tool edit, 114s TTL remaining)
- [free] src/routes/login.ts

Active repository leases (1):
- [sibling] src/auth.ts — auth-refactor (PID 48210, branch feat/oauth-pkce, tool edit, 114s left)
```

---

## Configuration (Optional Environment Variables)

`pi-no-clobber` works out of the box with zero configuration. Override defaults via environment variables when needed:

| Variable | Default | Description |
|---|---|---|
| `PI_NO_CLOBBER_DIR` | `<os.tmpdir()>/pi-no-clobber` | Base directory for atomic repo-scoped lease stores. |
| `PI_NO_CLOBBER_TTL` | `120` | Initial lease TTL in seconds (clamped to `5`–`3600`). |
| `PI_NO_CLOBBER_BASH_GUARD` | `on` | Set to `0`, `false`, or `off` to disable `bash` redirection scanning. |
| `PI_NO_CLOBBER_CONFIRM_TIMEOUT_MS` | `30000` | Timeout (ms) for interactive collision override confirmations in TUI mode. |
| `PI_NO_CLOBBER_NO_CONFIRM` | unset | Set to `1` to skip interactive prompts and always fail-closed block collisions. |

---

## Frequently Asked Questions (SEO & GEO)

### How do I stop multiple coding agent terminals overwriting files in the same repository?

Install `pi-no-clobber` with `pi install npm:pi-no-clobber`. Every Pi terminal automatically acquires an atomic, normalized-path TTL lease before executing `write`, `edit`, or `bash` file redirections. If a second terminal attempts to edit the same file while the first terminal's lease is active, `pi-no-clobber` intercepts the `tool_call` before any bytes hit disk and reports the exact holder session name, PID, Git branch, and remaining TTL.

### How does a cross-session file lease in Pi work without a background daemon?

Each Pi process writes small atomic lease records into a repo-hashed directory under `<os.tmpdir()>/pi-no-clobber/<repoHash>/`. Because lease acquisition uses atomic filesystem locking, normalized canonical paths, an expiration timestamp (`expiresAt`), and OS-level PID liveness probes (`process.kill(pid, 0)`), independent Pi terminals coordinate reliably with zero background daemon, zero network ports, and zero files created inside your Git working tree.

### How do you prevent parallel AI agents clobbering edits without manual git worktrees?

`git worktree` is great for long-lived multi-branch features, but spinning up separate worktrees duplicates build caches, `.env` files, and `node_modules` and forces branch merges for quick parallel tasks. `pi-no-clobber` lets multiple Pi terminals share one working tree safely by giving each active file an exclusive, short-lived TTL lease and exposing `check_file_leases` so sibling agents naturally work on disjoint files. You can also combine both — `pi-no-clobber` automatically scopes leases per canonical repo/worktree root and reads linked worktree `.git` pointers natively.

### What happens if a terminal crashes or is killed with `SIGKILL` while holding a file lease?

It never deadlocks. On clean exit, `session_shutdown` and a Node `process.once("exit")` hook release all owned leases immediately. If a terminal crashes abruptly or receives `kill -9`, the very next terminal touching that path checks both the TTL timestamp and `process.kill(holderPid, 0)`; seeing `ESRCH` (dead process) or an expired timestamp, it atomically sweeps and reclaims the lease with zero manual intervention.

For deeper technical answers (macOS `/private/var` symlink handling, `EPERM` PID checks, multi-target bash rollback, and Pi 1.12.0 packaging hygiene), see [`docs/faq.md`](./docs/faq.md) and [`llms.txt`](./llms.txt).

---

## Contributing & License

- Issues & pull requests: [github.com/liush2yuxjtu/pi-no-clobber](https://github.com/liush2yuxjtu/pi-no-clobber)
- Release history: [`CHANGELOG.md`](./CHANGELOG.md)
- License: [MIT](./LICENSE)
