# `pi-no-clobber` Launch Kit

> **DRAFTS ONLY — DO NOT AUTO-POST.**
> Every item in this document is a pre-launch draft awaiting explicit human review and approval.
> Do **not** publish to npm, create the public GitHub repository, or post on any external platform until the human operator explicitly approves each step.

---

## Pre-Launch Sequencing Gate

Complete these prerequisites in order after explicit human approval:

1. Merge `dist/viral-seo-geo` with `main` and merge [`SEO_PACKAGE_PATCH.json`](./SEO_PACKAGE_PATCH.json) into `package.json`.
2. Re-run `npm test`, `npm pack`, and clean-room `pi install <tarball>` verification.
3. Create public repository `https://github.com/liush2yuxjtu/pi-no-clobber` and push `main` + tag `v0.1.0` so `assets/preview.png` resolves at `https://raw.githubusercontent.com/liush2yuxjtu/pi-no-clobber/main/assets/preview.png`.
4. Publish `pi-no-clobber@0.1.0` to npm and confirm `pi install npm:pi-no-clobber` succeeds in a fresh `PI_CODING_AGENT_DIR`.
5. Publish GitHub Release `v0.1.0`, then post approved community drafts below.

---

## 1. X / Twitter Drafts

### Option A — Single Punchy Launch Post (Attach `assets/preview.png`)

```text
Running 4 AI coding terminals in the same repo? Stop them from silently overwriting each other's files.

pi-no-clobber adds zero-config expiring TTL file leases to Pi:
• Normalizes ./src/auth.ts ≡ /abs/src/auth.ts
• Auto-reclaims dead PIDs (zero deadlocks)
• 0 deps · 0 lockfiles in git

pi install npm:pi-no-clobber
https://github.com/liush2yuxjtu/pi-no-clobber
```

*(362 chars — for X Premium long posts; for standard ≤280-char posts use Option B below.)*

### Option B — 4-Tweet Technical Thread (Every Tweet ≤280 Chars)

**Tweet 1 (Attach `assets/preview.png`):**
```text
Running 4 AI coding terminals in the same repo?

Stop them from silently clobbering each other's edits.

pi-no-clobber adds zero-config expiring TTL file leases to Pi — normalized paths, dead-PID auto-reclaim, 0 runtime deps.

$ pi install npm:pi-no-clobber
```

**Tweet 2 (Problem & Primary Evidence):**
```text
Two parallel coding agents overwriting the same file is a real daily failure mode.

In anthropics/claude-code#76727 (28 comments), builders converged on two rules:
1. "Key on the normalized path being written" (@furkanyesildag)
2. "leases that expire" (@tonydzi)
```

**Tweet 3 (How It Works Under the Hood):**
```text
How pi-no-clobber stays zero-config and deadlock-free:
• realpathSync + ancestor walk (./src ≡ /abs ≡ symlinks)
• Atomic lease JSON in os.tmpdir() — zero git pollution
• 120s auto-renewed TTL + kill(pid, 0) reclaim
• Guards write, edit & bash redirects (>, >>, tee)
```

**Tweet 4 (Commands, Tool & Repo Link):**
```text
Also ships with:
• /lanes (status | list | release | force-unlock | ttl | bash on/off)
• check_file_leases tool so sibling agents inspect active leases before editing

MIT · 0 runtime deps · Pi 1.12 peerDeps:
https://github.com/liush2yuxjtu/pi-no-clobber
```

---

## 2. Show HN Draft

**Title:**
```text
Show HN: pi-no-clobber – Zero-config expiring TTL file leases for parallel Pi coding terminals
```

**URL:**
```text
https://github.com/liush2yuxjtu/pi-no-clobber
```

**Author's First Comment:**
```text
Hi HN,

I built `pi-no-clobber`, a zero-dependency Pi Coding Agent extension that stops independently launched AI coding terminals in the same repository checkout from silently overwriting each other's files.

### Why build this?
Running 3–4 coding agent terminals against one repo checkout has become a daily workflow, and silent last-writer-wins overwrites are painfully common. Manual `git worktree` solves isolation when you need separate branches, but for quick parallel edits on one checkout it duplicates `node_modules`, build caches, and `.env` files.

Reading through `anthropics/claude-code#76727`, two failure modes kept coming up in ad-hoc lock hooks:
1. Path aliasing (`./src/auth.ts` vs `/abs/repo/src/auth.ts` vs symlinked roots like `/var` and `/private/var` on macOS).
2. Permanent deadlocks when a terminal crashes or receives `SIGKILL`.

On the Pi ecosystem side, existing packages didn't fill the gap cleanly: `@zhushanwen/pi-file-lock` has `pi: null` (it's an internal mutex library, not a Pi extension), and `pi-metro` is a heavier message bus rather than a drop-in TTL file-lease shield.

### How it works (no daemon, no git pollution)
- **Normalized canonical keys**: strips `@` shorthands and `file://` URLs, expands `~`, and resolves via `fs.realpathSync` with deepest-existing-ancestor traversal for not-yet-created files.
- **Atomic temp-dir store**: writes repo-hashed lease JSON under `<os.tmpdir()>/pi-no-clobber/<repoHash>/` (overridable via `PI_NO_CLOBBER_DIR`) so nothing touches your Git working tree. Branch names are read directly from `.git/HEAD` (including linked worktree pointers) without spawning `git`.
- **Expiring TTL + PID liveness**: 120s default TTL (auto-renewed on successful edits) plus `process.kill(pid, 0)` liveness probing (`EPERM` treated as alive, `ESRCH` reclaimed atomically). Clean exits release all leases on `session_shutdown` and `process.once("exit")`.
- **Active collision guard + agent visibility**: guards `write`, `edit`, and conservative `bash` redirections (`>`, `>>`, `1>`, `&>`, `tee`, ignoring `/dev/*`, fd redirects, heredocs, globs, and unexpanded shell vars) with multi-target rollback. In TUI mode it opens `ctx.ui.confirm` showing the competing session name, PID, branch, and TTL remaining; in headless/RPC mode it fails closed. It also registers `/lanes` and a `check_file_leases` tool so agents can check active sibling leases before planning edits.

Install: `pi install npm:pi-no-clobber` (MIT, Node >=20, zero runtime deps).

Happy to hear how others are handling multi-terminal edit collisions or edge cases in shell-write detection!
```

---

## 3. Reddit Drafts

### 3A. `r/ClaudeAI`

**Title:**
```text
Built a zero-config TTL file-lease guard for parallel coding terminals (lessons from claude-code#76727, shipped for Pi)
```

**Body:**
```markdown
If you run 3–4 coding-agent terminals in the same repo at once, you've probably had two sessions silently clobber the same file — burning both work and tokens (a pain thread that keeps growing in `anthropics/claude-code#76727`, alongside heavy parallel agent use in `#116200`).

While building a zero-config Pi Coding Agent extension for this (`pi-no-clobber`, MIT), a few implementation details turned out to be useful for **anyone** trying to coordinate parallel terminals (whether in Pi or via Claude Code `PreToolUse` hooks):

1. **Normalize paths through the deepest existing ancestor**: `./src/auth.ts`, `/abs/repo/src/auth.ts`, and macOS `/var/...` vs `/private/var/...` symlinks all need to hash to the same key — including when a file doesn't exist on disk yet.
2. **Pair expiring TTLs with `process.kill(pid, 0)`**: Static lockfiles deadlock the first time a terminal crashes or gets killed. Auto-renewing a 120s TTL on each edit + reclaiming immediately when `kill(pid, 0)` returns `ESRCH` eliminates manual lock cleanup.
3. **Keep lease state in `os.tmpdir()` hashed by canonical repo root**: Never drop `.lock` files inside the repo where `git status` or an agent's `git add -A` can sweep them up.
4. **Watch conservative bash redirects too**: `write`/`edit` hooks miss `cat <<EOF > file` or `tee file`, while naive regexes false-positive on `2>&1` or `/dev/null`. A small shell tokenizer with rollback on multi-target commands keeps it safe.
5. **Give the model a read-only lease-check tool**: Exposing `check_file_leases` lets sibling agents see what files other terminals are touching *before* planning edits.

For anyone also using Pi Coding Agent:
- Install: `pi install npm:pi-no-clobber`
- Repo (MIT, 0 runtime deps): https://github.com/liush2yuxjtu/pi-no-clobber
- Slash command: `/lanes` (`status | list | release | force-unlock | ttl | bash on/off`)

Curious what guardrails people here are using when running multiple terminals on one working tree — worktrees everywhere, custom hooks, or manual file splitting?
```

### 3B. `r/ExperiencedDevs`

**Title:**
```text
Coordinating parallel AI coding terminals on a single working tree without git worktree sprawl (atomic tmpdir TTL file leases)
```

**Body:**
```markdown
Like many teams right now, I routinely run 2–4 independent coding-agent terminals in the same repository — one refactoring auth, another fixing a test or endpoint.

`git worktree` is the textbook answer for full isolation, and it's great for long-lived multi-branch work. For fast parallel tasks on one checkout, though, worktrees have real friction: duplicate `node_modules` / build caches, missing untracked `.env` files, and extra branch merges. On the other hand, running uncoordinated terminals on one working tree invites silent last-writer-wins overwrites.

I ended up building a lightweight file-lease extension for Pi Coding Agent (`pi-no-clobber`, MIT, zero runtime dependencies) around four filesystem invariants instead of a daemon or message broker:

- **Canonical path keying**: Resolve existing ancestors via `fs.realpathSync` so `./src/app.ts`, `/abs/repo/src/app.ts`, and symlink aliases collide deterministically, even for not-yet-created files.
- **No permanent deadlocks**: Every lease carries a short auto-renewing TTL (120s default) plus owner PID, session name, and Git branch (read directly from `.git/HEAD` without spawning `git`). Clean exits release on `session_shutdown` + `process.once("exit")`; crashes / `SIGKILL` are reclaimed atomically on the next touch via `process.kill(pid, 0)`.
- **Zero repo pollution**: Lease JSON files live in `<os.tmpdir()>/pi-no-clobber/<repoHash>/`.
- **Interactive override or fail-closed headless**: Interactive terminals get a confirmation prompt showing holder session, PID, branch, and TTL remaining; headless/CI/RPC sessions fail closed and can inspect active files via a `check_file_leases` tool.

Repo if anyone wants to inspect the lease store / two-process concurrency tests: https://github.com/liush2yuxjtu/pi-no-clobber

For those running multiple concurrent coding agents on larger monorepos: where do you draw the line between sharing a working tree with file leases vs enforcing separate worktrees or containers?
```

---

## 4. GitHub Release Notes (`v0.1.0`)

**Tag:** `v0.1.0`
**Release Title:** `v0.1.0 — Zero-Config Cross-Terminal TTL File Leases`

````markdown
![pi-no-clobber preview](https://raw.githubusercontent.com/liush2yuxjtu/pi-no-clobber/main/assets/preview.png)

## Install

```bash
pi install npm:pi-no-clobber
```

## Highlights

- **Zero-config repo-scoped TTL lease store**: Stores atomic lease records under `<os.tmpdir()>/pi-no-clobber/<repoHash>/` (configurable via `PI_NO_CLOBBER_DIR`) with zero working-tree pollution.
- **Canonical path normalization**: Resolves `@` shorthands, `file://` URLs, `~`, relative paths, absolute paths, and symlink aliases via `fs.realpathSync` with deepest-existing-ancestor traversal.
- **Deadlock-free liveness**: Combines auto-renewing TTLs (default `120s`, configurable `5`–`3600s`) with `process.kill(pid, 0)` PID liveness checks and `session_shutdown` / `process.once("exit")` cleanup.
- **Active `tool_call` collision guard**: Protects `write`, `edit`, and conservative `bash` redirections (`>`, `>>`, `1>`, `&>`, `tee`) with multi-target rollback, interactive `ctx.ui.confirm` override in TUI mode, and fail-closed blocking in headless/RPC mode.
- **Built-in `/lanes` command & `check_file_leases` tool**: Inspect sibling leases, adjust TTL, toggle bash redirect guarding, release owned leases, or force-unlock stuck paths with full tab autocompletion.
- **Strict Pi 1.12 package hygiene**: Zero runtime dependencies; host-provided packages declared strictly in `peerDependencies: "*"`.

## Documentation

- [README](https://github.com/liush2yuxjtu/pi-no-clobber#readme)
- [Technical FAQ](./docs/faq.md)
- [LLM / GEO Index (`llms.txt`)](./llms.txt)
- [Full Changelog](./CHANGELOG.md)
````

---

## 5. Value-First Engineering Reply Draft for `anthropics/claude-code#76727`

> **Target issue:** `https://github.com/anthropics/claude-code/issues/76727`
> **Guardrail:** Review tone and verify `pi-no-clobber` is live on GitHub/npm before posting manually or approving automated posting.

```markdown
Disclosure: I built an open-source MIT file-lease extension for Pi Coding Agent (`pi-no-clobber`) directly informed by this thread. Sharing the concrete filesystem/hook edge cases we hit in case they're helpful for anyone implementing `PreToolUse` lease guards or a first-party primitive in Claude Code.

Two points from this thread proved decisive in practice — @furkanyesildag's note to *"Key on the normalized path being written"* and @tonydzi's requirement for *"leases that expire"*. A few subtle holes we ran into while implementing and stress-testing two concurrent terminal processes against the same checkout:

1. **Non-existent targets & macOS symlink aliases break naive `path.resolve`**: If Session A writes `./src/new-dir/file.ts` and Session B writes `/private/var/.../src/new-dir/file.ts`, `fs.realpathSync` throws `ENOENT` on the full path. Walking upward to the deepest existing ancestor, calling `realpathSync` there, and reattaching trailing segments keeps relative, absolute, and symlinked keys identical even before the file exists.
2. **Combine TTL expiry with `process.kill(pid, 0)` (treating `EPERM` as alive)**: TTL alone forces a wait after `kill -9`, while PID checks alone don't protect against a wedged process. Checking both lets a sibling session atomically reclaim a dead-PID lease immediately while still expiring stuck sessions automatically.
3. **Store leases in `os.tmpdir()` keyed by `sha256(canonicalRepoRoot)`**: Keeps `git status` clean and prevents agents from accidentally staging lockfiles, while reading `.git/HEAD` directly (including linked worktree `gitdir:` pointers) avoids spawning a `git` subprocess on every tool call.
4. **Conservative `bash` write-target scanning + rollback**: Guarding only `Write`/`Edit` misses `cat <<EOF > file` and `tee file`, whereas greedy regexes false-positive on `2>&1`, `/dev/null`, or quoted strings. Tokenizing explicit redirection operators and rolling back newly acquired leases if a later target in a multi-target command collides prevented partial locks.
5. **Expose a read-only lease inspection tool to the model**: Blocking writes at `PreToolUse` / `tool_call` catches last-second collisions, but letting the agent call a `check_file_leases` tool before planning edits cuts down on wasted turns when multiple terminals share one tree.

If anyone wants to inspect or port the lease store / two-process concurrency tests (zero runtime deps, MIT, targeting Pi): https://github.com/liush2yuxjtu/pi-no-clobber
```
