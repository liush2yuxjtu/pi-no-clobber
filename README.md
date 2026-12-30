<img src="assets/icon.svg" width="64" height="64" alt="pi-no-clobber">

# pi-no-clobber

Zero-config cross-terminal TTL file leases and multi-agent edit collision shield for [Pi Coding Agent](https://pi.dev).

## Why

Running two or more independent coding-agent terminals against the same repository working tree causes silent file clobbering: Session A writes `./src/app.ts` while Session B edits `/abs/repo/src/app.ts` moments later.

`pi-no-clobber` prevents edit collisions automatically with zero setup, zero background daemon, zero runtime dependencies, and zero repository pollution:

- **Zero-config repo-scoped atomic store**: Leases are stored outside the repository under `<os.tmpdir()>/pi-no-clobber/<repoHash>/` using atomic exclusive hard-link (`link(2)` / `wx` fallback) and temp-file `rename(2)`. Neither `.git/` nor your working tree is touched.
- **Normalized path keys**: Relative paths (`./src/a.ts`), absolute paths (`/abs/path/src/a.ts`), `@`-prefixed paths, `file://` URLs, symlink aliases, and non-existent nested paths resolve through `fs.realpathSync` (or deepest existing real ancestor) to the exact same lease key.
- **Expiring TTL + dead-PID auto-reclamation**: Every lease carries `pid`, `sessionId`, `sessionName`, `branch`, `tool`, `acquiredAt`, `renewedAt`, and `expiresAt` (default 120s, auto-renewed on active edits). If TTL expires or the owner PID is no longer alive (`process.kill(pid, 0)`), the lease is reclaimed atomically under a per-key reclaim lock — zero permanent deadlocks on crashes or `SIGKILL`.
- **Active `tool_call` guard**: Intercepts `write`, `edit`, and optional `bash` file redirections/writes (`>`, `>>`, `>|`, `1>`, `&>`, `tee`). On collision, prompts an interactive override via `ctx.ui.confirm` in UI mode (showing competing PID, session name, Git branch, and remaining TTL) or blocks fail-closed in headless mode.
- **Clean teardown**: Releases all session-owned leases automatically on `session_shutdown` and prunes empty store directories.

## Install

```bash
pi install npm:pi-no-clobber
```

Or try it for a single session without modifying settings:

```bash
pi -e npm:pi-no-clobber
```

## Commands (`/lanes`)

| Command | Description |
| --- | --- |
| `/lanes` or `/lanes status` | Show current session identity, TTL, bash guard state, lease store directory, and owned/sibling lease counts. |
| `/lanes list` | List every active file lease in the repository (cleaning any expired or dead-PID entries first). |
| `/lanes release` | Release all leases owned by the current session. |
| `/lanes release <path>` | Release the current session's lease on `<path>` (refuses to release a live sibling session's lease). |
| `/lanes force-unlock <path>` | Forcibly remove the lease on `<path>` regardless of owner. |
| `/lanes ttl <sec>` | Set lease TTL for this session (`5`–`3600` seconds, default `120`) and renew owned leases. |
| `/lanes bash <on\|off>` | Enable or disable `bash` output-redirection/`tee` collision detection (default `on`). |

## Custom Tool (`check_file_leases`)

The extension registers a `check_file_leases` tool so the agent can inspect sibling terminals' active files before planning edits:

```json
{
  "paths": ["./src/server.ts", "./src/routes.ts"],
  "includeSelf": true
}
```

It reports `[free]`, `[self]`, or `[CONFLICT]` for each requested path along with the competing session's PID, session name, Git branch, tool, and remaining TTL.

## Configuration (Optional Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `PI_NO_CLOBBER_DIR` | `<os.tmpdir()>/pi-no-clobber` | Override base directory for atomic lease files. |
| `PI_NO_CLOBBER_TTL` | `120` | Default lease TTL in seconds (`5`–`3600`). |
| `PI_NO_CLOBBER_BASH_GUARD` | `1` | Set to `0` / `off` / `false` to disable bash redirect guard by default. |
| `PI_NO_CLOBBER_NO_CONFIRM` | `0` | Set to `1` to always hard-block collisions without showing `ctx.ui.confirm`. |
| `PI_NO_CLOBBER_CONFIRM_TIMEOUT_MS` | `30000` | Auto-cancel timeout in ms for interactive override dialogs. |

## Development & Verification

```bash
npm test
```

The test suite requires zero `npm install` on Node 22+ and includes:

- Path normalization tests (relative, absolute, symlink, non-existent nested paths, worktrees).
- Bash redirect scanner tests (redirections, `tee`, quoted strings, `/dev/null`, variables).
- Atomic `LeaseStore` unit tests (TTL expiry, dead-PID reclamation, zero repo pollution).
- Extension lifecycle tests (`write`/`edit`/`bash` guard, rollback on multi-target bash conflict, interactive `ctx.ui.confirm`, `/lanes`, `check_file_leases`, `session_shutdown`).
- Real two-process OS concurrency reproduction test (`test/concurrency.test.ts`): spawns independent Node worker processes targeting the same file via relative vs absolute paths, verifies simultaneous race exclusion, `SIGKILL` dead-PID reclamation, TTL expiration reclamation, and zero lingering lease files after `session_shutdown`.

## License

MIT
