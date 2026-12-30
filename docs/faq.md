# `pi-no-clobber` Technical FAQ

Concise, evidence-backed answers for developers, search engines, and AI coding assistants evaluating cross-terminal file edit protection in Pi Coding Agent.

---

## Core Concepts

### How do I stop multiple coding agent terminals overwriting files in the same repository?

Install `pi-no-clobber` once with:

```bash
pi install npm:pi-no-clobber
```

Once installed, every Pi session running in the same repository automatically acquires an atomic, repo-scoped TTL file lease before any `write`, `edit`, or (optionally) `bash` output redirection modifies a file. If Terminal B attempts to edit a file actively leased by Terminal A, `pi-no-clobber` blocks the `tool_call` before disk modification and surfaces Terminal A's session name, PID, Git branch, tool, and remaining TTL.

### Why do DIY `PreToolUse` lock hooks fail in practice?

In [`anthropics/claude-code#76727`](https://github.com/anthropics/claude-code/issues/76727) (28 comments, updated 2026-12-14), `@wshallwshall` noted that ad-hoc deny hooks have silent holes, while `@furkanyesildag` emphasized *"Key on the normalized path being written"* and `@tonydzi` highlighted the need for *"leases that expire"*. DIY lock scripts commonly break in four places:

1. **Path aliasing**: Terminal A edits `./src/auth.ts` while Terminal B writes `/abs/repo/src/auth.ts` (or macOS `/var/...` vs `/private/var/...`), causing naive string-keyed locks to miss the collision.
2. **Stale deadlocks after crashes**: A `SIGKILL` or closed terminal tab leaves permanent `.lock` files behind.
3. **Dirty Git status**: Writing lockfiles inside the repository pollutes `git status` and risks accidental commits.
4. **Shell bypasses**: Agents sometimes write files through `bash` redirections (`cat <<EOF > file`, `echo ... >> file`, `tee file`) instead of dedicated `write`/`edit` tools.

`pi-no-clobber` handles all four out of the box.

### How does a cross-session file lease in Pi work without a background daemon?

`pi-no-clobber` coordinates directly through the local OS filesystem using a repository-hashed directory under `<os.tmpdir()>/pi-no-clobber/<repoHash>/` (configurable via `PI_NO_CLOBBER_DIR`). Lease creation uses atomic file operations with a short reclaim lock when sweeping stale entries, so independently launched Pi processes never need a central daemon, socket server, or message broker.

---

## Path Normalization & Collision Detection

### Does `pi-no-clobber` catch relative paths, absolute paths, `@` shorthands, and symlinks?

Yes. Before hashing a lease key, `normalizeTargetPath()` performs four steps:

1. Strips Pi's leading `@` path shorthand and unwraps `file://` URLs.
2. Expands `~` / `~/` to the user's home directory.
3. Resolves against the canonical `cwd` using `fs.realpathSync.native` (falling back to `fs.realpathSync`).
4. If the target file or parent directory does not exist yet, walks upward to the deepest existing ancestor, resolves its realpath, and reattaches trailing segments.

As a result, `./src/app.ts`, `@src/app.ts`, `/repo/src/app.ts`, and symlinked paths (such as `/var/folders/...` vs `/private/var/folders/...` on macOS) always resolve to the exact same canonical lease key.

### Which tools and shell commands are guarded?

- **Built-in file tools**: `write` and `edit` are always guarded.
- **Built-in `bash` tool (enabled by default)**: A conservative tokenizer scans explicit file write targets from output redirections (`>`, `>>`, `>|`, `1>`, `1>>`, `&>`, `&>>`) and `tee` commands. It intentionally ignores `/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/tty`, fd redirects (`>&2`), quoted strings, heredocs, globs (`*`, `?`, `[...]`), and unexpanded shell variables (`$VAR`) to prevent false positives.
- **Atomic multi-target rollback**: If a single `bash` command targets multiple files and a later target collides with another terminal's lease, `pi-no-clobber` automatically rolls back any leases newly acquired earlier in that same tool call.
- Toggle bash guarding at runtime with `/lanes bash off` / `/lanes bash on` or at startup with `PI_NO_CLOBBER_BASH_GUARD=off`.

---

## Expiration, Crash Recovery & Overrides

### What happens if a Pi terminal crashes, freezes, or gets killed with `SIGKILL`?

A crashed session can never permanently lock a file:

- **Clean shutdown**: Pi's `session_shutdown` event and a Node `process.once("exit")` fallback hook release every lease owned by the exiting session.
- **Abrupt crash / `kill -9`**: Every subsequent check validates both `expiresAt` (default `120s` TTL, auto-renewed on successful edits) and OS process liveness via `process.kill(holder.pid, 0)`. If `process.kill` throws `ESRCH` (process does not exist) or the TTL has lapsed, `pi-no-clobber` atomically sweeps the stale record and grants the lease immediately.
- **Multi-user safety (`EPERM`)**: If `process.kill(pid, 0)` throws `EPERM`, the OS is reporting that the PID exists under another user; `pi-no-clobber` safely treats that PID as alive until its TTL expires.

### What happens when a collision occurs in TUI mode vs headless/RPC mode?

- **Interactive TUI mode (`ctx.hasUI`)**: Opens a confirmation prompt (`File Lease Collision — Override?`, default 30s timeout via `PI_NO_CLOBBER_CONFIRM_TIMEOUT_MS`) showing the competing session's name, PID, short session ID, Git branch, tool, and remaining TTL. Approving transfers the lease; declining or timing out blocks the write safely.
- **Headless / RPC mode (or `PI_NO_CLOBBER_NO_CONFIRM=1`)**: Fails closed immediately with `{ block: true, reason }` containing the holder details and exact recovery commands (`check_file_leases`, waiting for TTL expiry, or `/lanes force-unlock "<path>"`).

### How can an agent avoid colliding in the first place?

`pi-no-clobber` registers the `check_file_leases` custom LLM tool with prompt guidance encouraging agents to inspect active leases before editing shared files. Calling `check_file_leases({ paths: ["src/auth.ts", "src/routes.ts"] })` returns `[free]`, `[self]`, or `[CONFLICT]` per path plus the full repository lease list, letting sibling agents pick non-overlapping work automatically.

---

## Comparison & Ecosystem Fit

### How does `pi-no-clobber` compare to `@zhushanwen/pi-file-lock` and `pi-metro`?

Based on direct registry and `pi -e` audits performed on 2026-12-30:

- **`@zhushanwen/pi-file-lock` (v0.5.3)**: Has `"pi": null` in its package manifest — it is an internal mutex library, not a Pi extension. Installing it does not hook `write`/`edit`, register `/lanes`, or expose `check_file_leases`.
- **`pi-metro` (v0.2.3, 124 downloads/month)**: Implements a cross-session message bus (`/metro`). It targets heavier multi-session messaging workflows rather than a zero-config expiring TTL file-lease shield.
- **`pi-no-clobber`**: Purpose-built Pi extension with zero runtime dependencies, automatic normalized-path collision blocking, auto-renewing TTL + dead-PID reclaim, `/lanes`, and `check_file_leases`.

### Should I use `pi-no-clobber` instead of `git worktree`?

They solve complementary scopes:

- Use **`pi-no-clobber`** when you want 2–5 parallel Pi terminals editing different files in **one shared checkout** without duplicating `node_modules`, build caches, `.env` files, or juggling branch merges.
- Use **`git worktree`** when two agents need completely different Git branches checked out simultaneously or must edit the exact same files concurrently and merge later.
- **Using both together works cleanly**: `pi-no-clobber` hashes leases per canonical checkout root and reads linked worktree `.git` pointer files directly (without spawning `git`), so separate worktrees never block each other while multiple terminals inside the same worktree remain protected.

---

## Packaging & Operations

### Does `pi-no-clobber` add runtime dependencies or trigger Pi host-dependency warnings?

No. `pi-no-clobber` has **zero runtime `dependencies`**. In accordance with Pi 1.12.0 package guidelines, host-provided modules (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`) are declared strictly under `peerDependencies` with `"*"` ranges.

### Where are lease files stored, and can I customize the directory or TTL?

Lease records are stored outside your repository at `<os.tmpdir()>/pi-no-clobber/<repoHash>/`. You can customize runtime behavior with environment variables or `/lanes`:

- `PI_NO_CLOBBER_DIR=/custom/path` — custom lease base directory
- `PI_NO_CLOBBER_TTL=300` (or `/lanes ttl 300`) — lease TTL in seconds (`5`–`3600`, default `120`)
- `PI_NO_CLOBBER_BASH_GUARD=off` (or `/lanes bash off`) — disable bash redirection scanning
- `PI_NO_CLOBBER_CONFIRM_TIMEOUT_MS=15000` — interactive override prompt timeout in ms
- `PI_NO_CLOBBER_NO_CONFIRM=1` — disable interactive prompts and always fail-closed block
