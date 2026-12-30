# Changelog

All notable changes to `pi-no-clobber` are documented in this file.

## [0.1.0] - 2026-12-30

### Added
- Zero-config repo-scoped atomic TTL file lease store under `<os.tmpdir()>/pi-no-clobber/<repoHash>/` with zero working-tree pollution.
- Normalized path key engine (`realpathSync` with canonical existing-ancestor resolution) so relative paths, absolute paths, and symlink aliases collide cleanly.
- Automatic lease liveness verification combining expiring TTLs (default 120s, auto-renewed during active edits) and PID liveness checks (`process.kill(pid, 0)`) to prevent permanent deadlocks after crashes.
- Active `tool_call` collision guard for `write`, `edit`, and optional `bash` file redirections/writes, with interactive `ctx.ui.confirm` override in UI mode and fail-closed blocking in headless mode.
- Automatic cleanup of all session-owned leases on `session_shutdown`.
- `/lanes` slash command (`status | list | release [path] | force-unlock <path> | ttl <sec> | bash <on|off>`) with argument autocompletion.
- `check_file_leases` custom LLM tool for inspecting active sibling-terminal leases before planning edits.
