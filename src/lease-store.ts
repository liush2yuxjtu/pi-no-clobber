import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectGitBranch,
  findRepoRoot,
  formatDisplayPath,
  normalizeTargetPath,
  resolveExistingRealpath,
} from "./path-normalize.ts";

export const DEFAULT_TTL_SECONDS = 120;
export const MIN_TTL_SECONDS = 5;
export const MAX_TTL_SECONDS = 3600;
const RECLAIM_LOCK_TTL_MS = 5000;
const MAX_ACQUIRE_ATTEMPTS = 8;

export interface LeaseOwner {
  pid: number;
  sessionId: string;
  sessionName: string;
  branch?: string;
}

export interface LeaseRecord {
  version: 1;
  key: string;
  path: string;
  displayPath: string;
  repoRoot: string;
  pid: number;
  sessionId: string;
  sessionName: string;
  branch: string;
  tool: string;
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
  ttlMs: number;
}

export interface LeaseView extends LeaseRecord {
  remainingMs: number;
  isSelf: boolean;
  staleReason?: "expired" | "dead_pid";
}

export type AcquireLeaseResult =
  | { status: "acquired"; lease: LeaseRecord; reclaimedFrom?: LeaseRecord; reclaimedReason?: "expired" | "dead_pid" }
  | { status: "renewed"; lease: LeaseRecord }
  | { status: "stolen"; lease: LeaseRecord; previous: LeaseRecord }
  | { status: "conflict"; holder: LeaseRecord; remainingMs: number };

export interface LeaseStoreOptions {
  /** Override base directory for lease storage (defaults to `PI_NO_CLOBBER_DIR` or `<os.tmpdir()>/pi-no-clobber`). */
  baseDir?: string;
  /** Custom clock for deterministic tests. */
  now?: () => number;
  /** Custom PID liveness probe for deterministic tests. */
  isPidAlive?: (pid: number) => boolean;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but belongs to another user.
    if (code === "EPERM") return true;
    return false;
  }
}

export function sha256Hex(value: string, length = 32): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function resolveLeaseBaseDir(override?: string): string {
  const configured = override ?? process.env.PI_NO_CLOBBER_DIR;
  if (configured && configured.trim().length > 0) {
    return path.resolve(configured.trim());
  }
  return path.join(resolveExistingRealpath(os.tmpdir()), "pi-no-clobber");
}

function isLeaseRecord(value: unknown): value is LeaseRecord {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.version === 1 &&
    typeof obj.key === "string" &&
    typeof obj.path === "string" &&
    typeof obj.displayPath === "string" &&
    typeof obj.repoRoot === "string" &&
    typeof obj.pid === "number" &&
    typeof obj.sessionId === "string" &&
    typeof obj.sessionName === "string" &&
    typeof obj.branch === "string" &&
    typeof obj.tool === "string" &&
    typeof obj.acquiredAt === "number" &&
    typeof obj.renewedAt === "number" &&
    typeof obj.expiresAt === "number" &&
    typeof obj.ttlMs === "number"
  );
}

function isSameOwner(a: { pid: number; sessionId: string }, b: { pid: number; sessionId: string }): boolean {
  return a.pid === b.pid && a.sessionId === b.sessionId;
}

export class LeaseStore {
  readonly repoRoot: string;
  readonly repoHash: string;
  readonly storeDir: string;
  private readonly nowFn: () => number;
  private readonly pidAliveFn: (pid: number) => boolean;

  constructor(cwd: string, options: LeaseStoreOptions = {}) {
    this.repoRoot = findRepoRoot(cwd);
    this.repoHash = sha256Hex(this.repoRoot, 16);
    this.storeDir = path.join(resolveLeaseBaseDir(options.baseDir), this.repoHash);
    this.nowFn = options.now ?? (() => Date.now());
    this.pidAliveFn = options.isPidAlive ?? isProcessAlive;
  }

  private ensureStoreDir(): void {
    fs.mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
  }

  private leaseFilePath(key: string): string {
    return path.join(this.storeDir, `${key}.lease.json`);
  }

  private readLeaseFile(filePath: string): LeaseRecord | null {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return isLeaseRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Write a lease record to a unique temp file in `storeDir` for atomic link/rename.
   */
  private writeTempLeaseFile(record: LeaseRecord): string {
    this.ensureStoreDir();
    const nonce = crypto.randomBytes(6).toString("hex");
    const tmpPath = path.join(this.storeDir, `.tmp-${process.pid}-${nonce}.lease.json`);
    fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    return tmpPath;
  }

  private safeUnlink(filePath: string): void {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Already removed.
    }
  }

  /**
   * Atomically create `targetPath` from `tmpPath` ONLY if `targetPath` does not exist.
   * Uses hard-link (`link(2)`) so readers never observe an empty or half-written file,
   * with a `wx` fallback on filesystems without hard-link support.
   */
  private atomicCreateExclusive(record: LeaseRecord, targetPath: string): boolean {
    const tmpPath = this.writeTempLeaseFile(record);
    try {
      fs.linkSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        return false;
      }
      if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "EOPNOTSUPP") {
        try {
          fs.writeFileSync(targetPath, JSON.stringify(record, null, 2) + "\n", {
            encoding: "utf8",
            flag: "wx",
            mode: 0o600,
          });
          return true;
        } catch (wxErr) {
          if ((wxErr as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
            return false;
          }
          throw wxErr;
        }
      }
      throw err;
    } finally {
      this.safeUnlink(tmpPath);
    }
  }

  /**
   * Atomically replace `targetPath` with `record` via temp-file + `rename(2)`.
   */
  private atomicReplace(record: LeaseRecord, targetPath: string): void {
    const tmpPath = this.writeTempLeaseFile(record);
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      this.safeUnlink(tmpPath);
      throw err;
    }
  }

  getStaleReason(record: LeaseRecord, now = this.nowFn()): "expired" | "dead_pid" | undefined {
    if (now >= record.expiresAt) return "expired";
    if (!this.pidAliveFn(record.pid)) return "dead_pid";
    return undefined;
  }

  private withReclaimLock<T>(key: string, fn: () => T): T | undefined {
    this.ensureStoreDir();
    const lockPath = path.join(this.storeDir, `${key}.reclaim.lock`);
    const now = this.nowFn();
    const payload = JSON.stringify({ pid: process.pid, createdAt: now });

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(lockPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
        try {
          return fn();
        } finally {
          this.safeUnlink(lockPath);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
          throw err;
        }
        // Check if existing reclaim lock is itself stale (crashed process or >5s old).
        try {
          const raw = fs.readFileSync(lockPath, "utf8");
          const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
          const expired = typeof parsed.createdAt === "number" && now - parsed.createdAt > RECLAIM_LOCK_TTL_MS;
          const dead = typeof parsed.pid === "number" && !this.pidAliveFn(parsed.pid);
          if (expired || dead) {
            this.safeUnlink(lockPath);
            continue;
          }
        } catch {
          try {
            const st = fs.statSync(lockPath);
            if (now - st.mtimeMs > RECLAIM_LOCK_TTL_MS) {
              this.safeUnlink(lockPath);
              continue;
            }
          } catch {
            continue;
          }
        }
        return undefined;
      }
    }
    return undefined;
  }

  normalize(rawPath: string, cwd: string): { normalizedPath: string; displayPath: string; key: string } {
    const normalizedPath = normalizeTargetPath(rawPath, cwd);
    const displayPath = formatDisplayPath(normalizedPath, this.repoRoot);
    const key = sha256Hex(normalizedPath, 32);
    return { normalizedPath, displayPath, key };
  }

  acquireLease(params: {
    rawPath: string;
    cwd: string;
    owner: LeaseOwner;
    tool: string;
    ttlMs?: number;
    force?: boolean;
  }): AcquireLeaseResult {
    const { normalizedPath, displayPath, key } = this.normalize(params.rawPath, params.cwd);
    const targetPath = this.leaseFilePath(key);
    const ttlMs = params.ttlMs ?? DEFAULT_TTL_SECONDS * 1000;
    const branch = params.owner.branch ?? detectGitBranch(this.repoRoot);

    for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
      const now = this.nowFn();
      const freshRecord: LeaseRecord = {
        version: 1,
        key,
        path: normalizedPath,
        displayPath,
        repoRoot: this.repoRoot,
        pid: params.owner.pid,
        sessionId: params.owner.sessionId,
        sessionName: params.owner.sessionName,
        branch,
        tool: params.tool,
        acquiredAt: now,
        renewedAt: now,
        expiresAt: now + ttlMs,
        ttlMs,
      };

      // Fast atomic create when no lease file exists yet.
      if (this.atomicCreateExclusive(freshRecord, targetPath)) {
        return { status: "acquired", lease: freshRecord };
      }

      // Lease already exists: inspect it.
      const existing = this.readLeaseFile(targetPath);
      if (!existing) {
        if (!fs.existsSync(targetPath)) {
          // Released concurrently; retry.
          continue;
        }
        // Corrupt file: reclaim under per-key lock.
        const reclaimed = this.withReclaimLock(key, () => {
          const check = this.readLeaseFile(targetPath);
          if (check && !this.getStaleReason(check, this.nowFn()) && !isSameOwner(check, params.owner) && !params.force) {
            return {
              status: "conflict" as const,
              holder: check,
              remainingMs: Math.max(0, check.expiresAt - this.nowFn()),
            };
          }
          this.atomicReplace(freshRecord, targetPath);
          return { status: "acquired" as const, lease: freshRecord };
        });
        if (reclaimed) return reclaimed;
        continue;
      }

      // Same owner: renew atomically.
      if (isSameOwner(existing, params.owner)) {
        const renewed: LeaseRecord = {
          ...existing,
          displayPath,
          sessionName: params.owner.sessionName,
          branch,
          tool: params.tool,
          renewedAt: now,
          expiresAt: now + ttlMs,
          ttlMs,
        };
        this.atomicReplace(renewed, targetPath);
        return { status: "renewed", lease: renewed };
      }

      // Different owner: check liveness / TTL expiry.
      const staleReason = this.getStaleReason(existing, now);
      if (staleReason) {
        const reclaimed = this.withReclaimLock(key, () => {
          const current = this.readLeaseFile(targetPath);
          if (!current) {
            if (this.atomicCreateExclusive(freshRecord, targetPath)) {
              return { status: "acquired" as const, lease: freshRecord };
            }
            return undefined;
          }
          if (isSameOwner(current, params.owner)) {
            const renewed: LeaseRecord = {
              ...current,
              displayPath,
              sessionName: params.owner.sessionName,
              branch,
              tool: params.tool,
              renewedAt: this.nowFn(),
              expiresAt: this.nowFn() + ttlMs,
              ttlMs,
            };
            this.atomicReplace(renewed, targetPath);
            return { status: "renewed" as const, lease: renewed };
          }
          const currentStale = this.getStaleReason(current, this.nowFn());
          if (!currentStale && !params.force) {
            return {
              status: "conflict" as const,
              holder: current,
              remainingMs: Math.max(0, current.expiresAt - this.nowFn()),
            };
          }
          this.atomicReplace(freshRecord, targetPath);
          return {
            status: "acquired" as const,
            lease: freshRecord,
            reclaimedFrom: current,
            reclaimedReason: currentStale ?? staleReason,
          };
        });
        if (reclaimed) return reclaimed;
        continue;
      }

      // Competing live lease held by another session.
      if (params.force) {
        this.atomicReplace(freshRecord, targetPath);
        return { status: "stolen", lease: freshRecord, previous: existing };
      }

      return {
        status: "conflict",
        holder: existing,
        remainingMs: Math.max(0, existing.expiresAt - now),
      };
    }

    // Fallback check after contention retries.
    const latest = this.readLeaseFile(targetPath);
    if (latest && !isSameOwner(latest, params.owner)) {
      return {
        status: "conflict",
        holder: latest,
        remainingMs: Math.max(0, latest.expiresAt - this.nowFn()),
      };
    }
    throw new Error(`Failed to acquire lease for ${displayPath} due to concurrent contention.`);
  }

  renewLease(params: {
    rawPath: string;
    cwd: string;
    owner: LeaseOwner;
    ttlMs?: number;
  }): LeaseRecord | null {
    const { key } = this.normalize(params.rawPath, params.cwd);
    const targetPath = this.leaseFilePath(key);
    const existing = this.readLeaseFile(targetPath);
    if (!existing || !isSameOwner(existing, params.owner)) {
      return null;
    }
    const now = this.nowFn();
    const ttlMs = params.ttlMs ?? existing.ttlMs;
    const updated: LeaseRecord = {
      ...existing,
      sessionName: params.owner.sessionName,
      branch: params.owner.branch ?? detectGitBranch(this.repoRoot),
      renewedAt: now,
      expiresAt: now + ttlMs,
      ttlMs,
    };
    this.atomicReplace(updated, targetPath);
    return updated;
  }

  inspectPath(rawPath: string, cwd: string, self?: { pid: number; sessionId: string }): LeaseView | null {
    const { key } = this.normalize(rawPath, cwd);
    const targetPath = this.leaseFilePath(key);
    const existing = this.readLeaseFile(targetPath);
    if (!existing) return null;

    const now = this.nowFn();
    const staleReason = this.getStaleReason(existing, now);
    if (staleReason) {
      this.withReclaimLock(key, () => {
        const recheck = this.readLeaseFile(targetPath);
        if (recheck && this.getStaleReason(recheck, this.nowFn())) {
          this.safeUnlink(targetPath);
        }
      });
      return null;
    }

    return {
      ...existing,
      remainingMs: Math.max(0, existing.expiresAt - now),
      isSelf: self ? isSameOwner(existing, self) : false,
    };
  }

  releaseLease(
    rawPath: string,
    cwd: string,
    owner: { pid: number; sessionId: string },
  ): { status: "released"; lease: LeaseRecord } | { status: "not_found" } | { status: "not_owner"; holder: LeaseRecord } {
    const { key } = this.normalize(rawPath, cwd);
    const targetPath = this.leaseFilePath(key);
    const existing = this.readLeaseFile(targetPath);
    if (!existing) {
      return { status: "not_found" };
    }
    const staleReason = this.getStaleReason(existing, this.nowFn());
    if (staleReason) {
      this.safeUnlink(targetPath);
      this.tryPruneEmptyStoreDir();
      return { status: "not_found" };
    }
    if (!isSameOwner(existing, owner)) {
      return { status: "not_owner", holder: existing };
    }
    this.safeUnlink(targetPath);
    this.tryPruneEmptyStoreDir();
    return { status: "released", lease: existing };
  }

  forceUnlock(rawPath: string, cwd: string): LeaseRecord | null {
    const { key } = this.normalize(rawPath, cwd);
    const targetPath = this.leaseFilePath(key);
    const existing = this.readLeaseFile(targetPath);
    this.safeUnlink(targetPath);
    this.tryPruneEmptyStoreDir();
    return existing;
  }

  releaseAllForSession(owner: { pid: number; sessionId: string }): { released: LeaseRecord[]; sweptStale: number } {
    const released: LeaseRecord[] = [];
    let sweptStale = 0;

    if (!fs.existsSync(this.storeDir)) {
      return { released, sweptStale };
    }

    const now = this.nowFn();
    for (const entry of fs.readdirSync(this.storeDir)) {
      if (!entry.endsWith(".lease.json") || entry.startsWith(".tmp-")) continue;
      const fullPath = path.join(this.storeDir, entry);
      const record = this.readLeaseFile(fullPath);
      if (!record) {
        this.safeUnlink(fullPath);
        sweptStale++;
        continue;
      }
      if (isSameOwner(record, owner)) {
        this.safeUnlink(fullPath);
        released.push(record);
        continue;
      }
      if (this.getStaleReason(record, now)) {
        this.withReclaimLock(record.key, () => {
          const recheck = this.readLeaseFile(fullPath);
          if (recheck && this.getStaleReason(recheck, this.nowFn())) {
            this.safeUnlink(fullPath);
            sweptStale++;
          }
        });
      }
    }

    this.tryPruneEmptyStoreDir();
    return { released, sweptStale };
  }

  listLeases(options: { self?: { pid: number; sessionId: string }; sweepStale?: boolean } = {}): {
    leases: LeaseView[];
    sweptStale: number;
  } {
    const sweepStale = options.sweepStale ?? true;
    const leases: LeaseView[] = [];
    let sweptStale = 0;

    if (!fs.existsSync(this.storeDir)) {
      return { leases, sweptStale };
    }

    const now = this.nowFn();
    for (const entry of fs.readdirSync(this.storeDir)) {
      if (!entry.endsWith(".lease.json") || entry.startsWith(".tmp-")) continue;
      const fullPath = path.join(this.storeDir, entry);
      const record = this.readLeaseFile(fullPath);
      if (!record) {
        if (sweepStale) {
          this.safeUnlink(fullPath);
          sweptStale++;
        }
        continue;
      }
      const staleReason = this.getStaleReason(record, now);
      if (staleReason) {
        if (sweepStale) {
          this.withReclaimLock(record.key, () => {
            const recheck = this.readLeaseFile(fullPath);
            if (recheck && this.getStaleReason(recheck, this.nowFn())) {
              this.safeUnlink(fullPath);
              sweptStale++;
            }
          });
        }
        continue;
      }
      leases.push({
        ...record,
        remainingMs: Math.max(0, record.expiresAt - now),
        isSelf: options.self ? isSameOwner(record, options.self) : false,
      });
    }

    leases.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
    if (sweepStale) {
      this.tryPruneEmptyStoreDir();
    }
    return { leases, sweptStale };
  }

  updateSessionLeases(owner: LeaseOwner, ttlMs?: number): number {
    if (!fs.existsSync(this.storeDir)) return 0;
    let updatedCount = 0;
    const now = this.nowFn();
    const branch = owner.branch ?? detectGitBranch(this.repoRoot);

    for (const entry of fs.readdirSync(this.storeDir)) {
      if (!entry.endsWith(".lease.json") || entry.startsWith(".tmp-")) continue;
      const fullPath = path.join(this.storeDir, entry);
      const record = this.readLeaseFile(fullPath);
      if (!record || !isSameOwner(record, owner)) continue;
      if (this.getStaleReason(record, now)) {
        this.safeUnlink(fullPath);
        continue;
      }
      const effectiveTtl = ttlMs ?? record.ttlMs;
      const updated: LeaseRecord = {
        ...record,
        sessionName: owner.sessionName,
        branch,
        renewedAt: now,
        expiresAt: now + effectiveTtl,
        ttlMs: effectiveTtl,
      };
      this.atomicReplace(updated, fullPath);
      updatedCount++;
    }
    return updatedCount;
  }

  private tryPruneEmptyStoreDir(): void {
    try {
      const remaining = fs.readdirSync(this.storeDir);
      if (remaining.length === 0) {
        fs.rmdirSync(this.storeDir);
      }
    } catch {
      // Directory not empty or already removed.
    }
  }
}

export function formatRemainingSeconds(remainingMs: number): string {
  const secs = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${secs}s`;
}
