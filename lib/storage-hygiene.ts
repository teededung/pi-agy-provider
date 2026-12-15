import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { supportsAgyIncrementalTaskLog } from "./agy-diagnostics.ts";

const SQLITE_MAGIC = "SQLite format 3\0";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_TARGET_SQLITE_PAGE_SIZE = 4096;
/** Default size cap for automatic pre-resume / post-shutdown page_size downgrade (64 MB). */
export const DEFAULT_AUTO_OPTIMIZE_MAX_BYTES = 64 * 1024 * 1024;
/** Threshold for warning about oversized `brain/<id>/.system_generated/tasks/task-*.log` files. */
export const DEFAULT_LARGE_TASK_LOG_BYTES = 10 * 1024 * 1024;

export function defaultAgyCliDir(homeDirectory = os.homedir()): string {
  return path.join(homeDirectory, ".gemini", "antigravity-cli");
}

export function defaultAgyConversationsDir(homeDirectory = os.homedir()): string {
  return path.join(defaultAgyCliDir(homeDirectory), "conversations");
}

/**
 * Read SQLite `page_size` directly from the 18-byte file header without
 * opening SQLite or acquiring any locks (< 0.05 ms).
 */
export function readSqlitePageSize(dbPath: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(dbPath, "r");
    const header = Buffer.alloc(18);
    const bytesRead = readSync(fd, header, 0, 18, 0);
    if (bytesRead < 18) return undefined;
    if (header.subarray(0, 16).toString("latin1") !== SQLITE_MAGIC) return undefined;
    const raw = header.readUInt16BE(16);
    const pageSize = raw === 1 ? 65536 : raw;
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
      return undefined;
    }
    return pageSize;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export type OptimizePageSizeStatus =
  | "optimized"
  | "already-optimal"
  | "missing"
  | "skipped-too-large"
  | "busy"
  | "error";

export interface OptimizePageSizeResult {
  status: OptimizePageSizeStatus;
  beforePageSize?: number;
  afterPageSize?: number;
  beforeBytes?: number;
  afterBytes?: number;
  error?: string;
}

export interface OptimizePageSizeOptions {
  conversationsDir?: string;
  maxBytes?: number;
  targetPageSize?: number;
}

function isSqliteBusyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /locked|busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
}

/**
 * Safely downgrade a closed agy conversation SQLite DB from 32 KB pages to
 * 4 KB pages (`PRAGMA journal_mode = DELETE; PRAGMA page_size = 4096; VACUUM;
 * PRAGMA journal_mode = WAL;`).
 *
 * Because switching WAL -> DELETE requires an exclusive WAL lock, any DB held
 * open by another live `agy` process is immediately rejected with `SQLITE_BUSY`
 * (`status: "busy"`) without modifying a single byte.
 */
export function optimizeAgyConversationPageSize(
  conversationId: string | undefined,
  options: OptimizePageSizeOptions = {},
): OptimizePageSizeResult {
  if (!conversationId || !UUID_RE.test(conversationId)) {
    return { status: "missing" };
  }
  const conversationsDir = options.conversationsDir ?? defaultAgyConversationsDir();
  const targetPageSize = options.targetPageSize ?? DEFAULT_TARGET_SQLITE_PAGE_SIZE;
  const maxBytes = options.maxBytes ?? DEFAULT_AUTO_OPTIMIZE_MAX_BYTES;
  const dbPath = path.join(conversationsDir, `${conversationId}.db`);

  let beforeBytes: number;
  let beforeAtime: Date;
  let beforeMtime: Date;
  try {
    const st = statSync(dbPath);
    if (!st.isFile() || st.size < 100) return { status: "missing" };
    beforeBytes = st.size;
    beforeAtime = st.atime;
    beforeMtime = st.mtime;
  } catch {
    return { status: "missing" };
  }

  const beforePageSize = readSqlitePageSize(dbPath);
  if (beforePageSize === undefined) {
    return { status: "missing" };
  }
  if (beforePageSize <= targetPageSize) {
    return { status: "already-optimal", beforePageSize, afterPageSize: beforePageSize, beforeBytes };
  }
  if (beforeBytes > maxBytes) {
    return { status: "skipped-too-large", beforePageSize, beforeBytes };
  }

  let db: DatabaseSync | undefined;
  let switchedToDelete = false;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 0;");
    const jmRow = db.prepare("PRAGMA journal_mode = DELETE").get() as
      | { journal_mode?: string }
      | undefined;
    if ((jmRow?.journal_mode ?? "").toLowerCase() !== "delete") {
      return { status: "busy", beforePageSize, beforeBytes };
    }
    switchedToDelete = true;
    db.exec(`PRAGMA page_size = ${targetPageSize};`);
    db.exec("VACUUM;");
    db.exec("PRAGMA journal_mode = WAL;");
    switchedToDelete = false;
  } catch (error) {
    if (switchedToDelete && db) {
      try {
        db.exec("PRAGMA journal_mode = WAL;");
      } catch {
        // Best-effort restore.
      }
    }
    if (isSqliteBusyError(error)) {
      return { status: "busy", beforePageSize, beforeBytes };
    }
    return {
      status: "error",
      beforePageSize,
      beforeBytes,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  try {
    utimesSync(dbPath, beforeAtime, beforeMtime);
  } catch {
    // Best-effort mtime preservation so age-based cleaners remain accurate.
  }

  const afterPageSize = readSqlitePageSize(dbPath);
  let afterBytes: number | undefined;
  try {
    afterBytes = statSync(dbPath).size;
  } catch {
    afterBytes = undefined;
  }
  return {
    status: afterPageSize === targetPageSize ? "optimized" : "error",
    beforePageSize,
    afterPageSize,
    beforeBytes,
    afterBytes,
  };
}

function readVarint(buf: Buffer, offset: number): { value: number; next: number } | undefined {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos]!;
    pos += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
    if (shift > 35) return undefined;
  }
  return undefined;
}

interface TopLevelProtoField {
  fieldNumber: number;
  wireType: number;
  raw: Buffer;
  body?: Buffer;
}

function parseTopLevelProtoFields(buf: Buffer): TopLevelProtoField[] | undefined {
  const fields: TopLevelProtoField[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const fieldStart = offset;
    const tagInfo = readVarint(buf, offset);
    if (!tagInfo) return undefined;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;
    offset = tagInfo.next;

    if (wireType === 0) {
      const val = readVarint(buf, offset);
      if (!val) return undefined;
      offset = val.next;
      fields.push({ fieldNumber, wireType, raw: buf.subarray(fieldStart, offset) });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return undefined;
      offset += 8;
      fields.push({ fieldNumber, wireType, raw: buf.subarray(fieldStart, offset) });
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return undefined;
      offset += 4;
      fields.push({ fieldNumber, wireType, raw: buf.subarray(fieldStart, offset) });
    } else if (wireType === 2) {
      const lenInfo = readVarint(buf, offset);
      if (!lenInfo || lenInfo.next + lenInfo.value > buf.length) return undefined;
      const bodyStart = lenInfo.next;
      const bodyEnd = bodyStart + lenInfo.value;
      offset = bodyEnd;
      fields.push({
        fieldNumber,
        wireType,
        raw: buf.subarray(fieldStart, bodyEnd),
        body: buf.subarray(bodyStart, bodyEnd),
      });
    } else {
      return undefined;
    }
  }
  return fields;
}

function extractMapEntryStringKey(entryBody: Buffer): string | undefined {
  const inner = parseTopLevelProtoFields(entryBody);
  if (!inner) return undefined;
  const keyField = inner.find((f) => f.fieldNumber === 1 && f.wireType === 2 && f.body);
  return keyField?.body ? keyField.body.toString("utf-8") : undefined;
}

export interface ProtoStripResult {
  removed: number;
  beforeBytes: number;
  afterBytes: number;
}

function filterSummaryProtoEntries(
  protoPath: string,
  shouldKeepKey: (lowerKey: string) => boolean,
): ProtoStripResult {
  if (!existsSync(protoPath)) {
    return { removed: 0, beforeBytes: 0, afterBytes: 0 };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(protoPath);
  } catch {
    return { removed: 0, beforeBytes: 0, afterBytes: 0 };
  }
  const fields = parseTopLevelProtoFields(buf);
  if (!fields) {
    return { removed: 0, beforeBytes: buf.length, afterBytes: buf.length };
  }

  const kept: Buffer[] = [];
  let removed = 0;
  for (const field of fields) {
    if (field.fieldNumber === 1 && field.wireType === 2 && field.body) {
      const key = extractMapEntryStringKey(field.body);
      if (key && !shouldKeepKey(key.toLowerCase())) {
        removed += 1;
        continue;
      }
    }
    kept.push(field.raw);
  }

  if (removed === 0) {
    return { removed: 0, beforeBytes: buf.length, afterBytes: buf.length };
  }

  const nextBuf = Buffer.concat(kept);
  const tmpPath = `${protoPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, nextBuf, { mode: 0o600 });
    renameSync(tmpPath, protoPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    return { removed: 0, beforeBytes: buf.length, afterBytes: buf.length };
  }
  return { removed, beforeBytes: buf.length, afterBytes: nextBuf.length };
}

/**
 * Remove field-1 map entries from `jetbox_summaries_proto.pb` whose conversation
 * IDs are no longer in `liveIds`, preserving all unknown fields verbatim.
 */
export function stripOrphanedSummaryProtoEntries(
  protoPath: string,
  liveIds: ReadonlySet<string>,
): ProtoStripResult {
  const lowerLive = new Set(Array.from(liveIds, (id) => id.toLowerCase()));
  return filterSummaryProtoEntries(protoPath, (key) => lowerLive.has(key));
}

/** Remove specific conversation IDs from `jetbox_summaries_proto.pb`. */
export function removeIdsFromSummaryProto(
  protoPath: string,
  idsToRemove: ReadonlySet<string>,
): ProtoStripResult {
  if (idsToRemove.size === 0) {
    const bytes = existsSync(protoPath) ? statSync(protoPath).size : 0;
    return { removed: 0, beforeBytes: bytes, afterBytes: bytes };
  }
  const lowerRemove = new Set(Array.from(idsToRemove, (id) => id.toLowerCase()));
  return filterSummaryProtoEntries(protoPath, (key) => !lowerRemove.has(key));
}

export interface AgyStorageHealth {
  baseDir: string;
  conversations: {
    count: number;
    totalBytes: number;
    page32kCount: number;
    page4kCount: number;
    otherPageCount: number;
    activeWalCount: number;
    activeWalBytes: number;
  };
  summariesDb: {
    exists: boolean;
    bytes: number;
    totalRows: number;
    orphanedRows: number;
    orphanedFtsChunks: number;
  };
  summariesProto: {
    exists: boolean;
    bytes: number;
    totalEntries: number;
    orphanedEntries: number;
  };
  orphanedBrainDirs: {
    count: number;
    bytes: number;
  };
  largestTaskLog?: {
    path: string;
    bytes: number;
  };
  largeTaskLogsCount: number;
  largeTaskLogThresholdBytes: number;
}

function directoryBytesSafe(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += directoryBytesSafe(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // Ignore races.
        }
      }
    }
  } catch {
    // Ignore unreadable dirs.
  }
  return total;
}

export function inspectAgyStorageHealth(
  baseDir = defaultAgyCliDir(),
  options: { largeTaskLogBytes?: number } = {},
): AgyStorageHealth {
  const largeTaskLogThresholdBytes = options.largeTaskLogBytes ?? DEFAULT_LARGE_TASK_LOG_BYTES;
  const convDir = path.join(baseDir, "conversations");
  const liveIds = new Set<string>();
  const conversations = {
    count: 0,
    totalBytes: 0,
    page32kCount: 0,
    page4kCount: 0,
    otherPageCount: 0,
    activeWalCount: 0,
    activeWalBytes: 0,
  };

  if (existsSync(convDir)) {
    try {
      for (const file of readdirSync(convDir)) {
        if (!file.endsWith(".db")) continue;
        const cid = file.slice(0, -3);
        const full = path.join(convDir, file);
        let size = 0;
        try {
          const st = statSync(full);
          if (!st.isFile()) continue;
          size = st.size;
        } catch {
          continue;
        }
        liveIds.add(cid.toLowerCase());
        conversations.count += 1;
        conversations.totalBytes += size;
        const pageSize = readSqlitePageSize(full);
        if (pageSize === 32768) conversations.page32kCount += 1;
        else if (pageSize === 4096) conversations.page4kCount += 1;
        else if (pageSize !== undefined) conversations.otherPageCount += 1;

        const walPath = `${full}-wal`;
        try {
          const walSize = statSync(walPath).size;
          if (walSize > 0) {
            conversations.activeWalCount += 1;
            conversations.activeWalBytes += walSize;
          }
        } catch {
          // No WAL file.
        }
      }
    } catch {
      // Ignore unreadable conversations dir.
    }
  }

  const summariesDbPath = path.join(baseDir, "conversation_summaries.db");
  const summariesDb = {
    exists: false,
    bytes: 0,
    totalRows: 0,
    orphanedRows: 0,
    orphanedFtsChunks: 0,
  };
  if (existsSync(summariesDbPath)) {
    try {
      summariesDb.exists = true;
      summariesDb.bytes = statSync(summariesDbPath).size;
      const db = new DatabaseSync(summariesDbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 500;");
        const rows = db
          .prepare("SELECT conversation_id FROM conversation_summaries")
          .all() as Array<{ conversation_id?: string }>;
        summariesDb.totalRows = rows.length;
        for (const row of rows) {
          const cid = row.conversation_id?.trim().toLowerCase();
          if (cid && !liveIds.has(cid)) {
            summariesDb.orphanedRows += 1;
          }
        }
        try {
          const ftsRows = db
            .prepare(
              "SELECT conversation_id, COUNT(*) AS cnt FROM conversations_fts GROUP BY conversation_id",
            )
            .all() as Array<{ conversation_id?: string; cnt?: number }>;
          for (const row of ftsRows) {
            const cid = row.conversation_id?.trim().toLowerCase();
            if (cid && !liveIds.has(cid)) {
              summariesDb.orphanedFtsChunks += Number(row.cnt ?? 0);
            }
          }
        } catch {
          // Optional FTS table on older agy versions.
        }
      } finally {
        db.close();
      }
    } catch {
      // Best-effort read-only inspection.
    }
  }

  const summariesProtoPath = path.join(baseDir, "jetbox_summaries_proto.pb");
  const summariesProto = { exists: false, bytes: 0, totalEntries: 0, orphanedEntries: 0 };
  if (existsSync(summariesProtoPath)) {
    try {
      const buf = readFileSync(summariesProtoPath);
      summariesProto.exists = true;
      summariesProto.bytes = buf.length;
      const fields = parseTopLevelProtoFields(buf);
      if (fields) {
        for (const field of fields) {
          if (field.fieldNumber === 1 && field.wireType === 2 && field.body) {
            summariesProto.totalEntries += 1;
            const key = extractMapEntryStringKey(field.body);
            if (key && !liveIds.has(key.toLowerCase())) {
              summariesProto.orphanedEntries += 1;
            }
          }
        }
      }
    } catch {
      // Best-effort inspection.
    }
  }

  const brainDir = path.join(baseDir, "brain");
  const orphanedBrainDirs = { count: 0, bytes: 0 };
  let largestTaskLog: { path: string; bytes: number } | undefined;
  let largeTaskLogsCount = 0;
  if (existsSync(brainDir)) {
    try {
      for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryDir = path.join(brainDir, entry.name);
        if (UUID_RE.test(entry.name) && !liveIds.has(entry.name.toLowerCase())) {
          orphanedBrainDirs.count += 1;
          orphanedBrainDirs.bytes += directoryBytesSafe(entryDir);
        }
        const tasksDir = path.join(entryDir, ".system_generated", "tasks");
        if (existsSync(tasksDir)) {
          try {
            for (const file of readdirSync(tasksDir)) {
              if (!file.endsWith(".log")) continue;
              const full = path.join(tasksDir, file);
              try {
                const sz = statSync(full).size;
                if (!largestTaskLog || sz > largestTaskLog.bytes) {
                  largestTaskLog = { path: full, bytes: sz };
                }
                if (sz >= largeTaskLogThresholdBytes) {
                  largeTaskLogsCount += 1;
                }
              } catch {
                // Ignore races.
              }
            }
          } catch {
            // Ignore unreadable tasks dir.
          }
        }
      }
    } catch {
      // Ignore unreadable brain dir.
    }
  }

  return {
    baseDir,
    conversations,
    summariesDb,
    summariesProto,
    orphanedBrainDirs,
    ...(largestTaskLog ? { largestTaskLog } : {}),
    largeTaskLogsCount,
    largeTaskLogThresholdBytes,
  };
}

export function formatStorageBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

export function formatAgyStorageHealthLines(
  health: AgyStorageHealth,
  options: { agyVersion?: string } = {},
): string[] {
  const lines: string[] = [];
  const conv = health.conversations;
  const sum = health.summariesDb;
  const proto = health.summariesProto;
  const walPart =
    conv.activeWalCount > 0
      ? ` · wal=${formatStorageBytes(conv.activeWalBytes)} (${conv.activeWalCount})`
      : "";
  const ftsPart = sum.orphanedFtsChunks > 0 ? `, ${sum.orphanedFtsChunks} orphan fts` : "";
  lines.push(
    `storage: conversations=${conv.count} (${formatStorageBytes(conv.totalBytes)}, ${conv.page32kCount}x32KB ${conv.page4kCount}x4KB${walPart}) · summaries=${formatStorageBytes(sum.bytes)} (${sum.orphanedRows} orphan${ftsPart}) · proto=${formatStorageBytes(proto.bytes)} (${proto.orphanedEntries} orphan)`,
  );

  const issueParts: string[] = [];
  if (conv.page32kCount > 0) issueParts.push(`${conv.page32kCount} DBs use 32KB pages`);
  if (sum.orphanedRows > 0) issueParts.push(`${sum.orphanedRows} orphaned summaries`);
  if (sum.orphanedFtsChunks > 0) issueParts.push(`${sum.orphanedFtsChunks} orphaned FTS chunks`);
  if (proto.orphanedEntries > 0) issueParts.push(`${proto.orphanedEntries} orphaned proto entries`);
  if (health.orphanedBrainDirs.count > 0) {
    issueParts.push(
      `${health.orphanedBrainDirs.count} orphaned brain dirs (${formatStorageBytes(health.orphanedBrainDirs.bytes)})`,
    );
  }
  if (issueParts.length > 0) {
    lines.push(
      `storage: WARN ${issueParts.join(", ")}; run \`/agy-conversations optimize --dry-run\`.`,
    );
  }
  if (health.largeTaskLogsCount > 0 && health.largestTaskLog) {
    const rel = path.relative(health.baseDir, health.largestTaskLog.path);
    const hasIncrementalLogFix = supportsAgyIncrementalTaskLog(options.agyVersion);
    lines.push(
      hasIncrementalLogFix
        ? `storage: WARN ${health.largeTaskLogsCount} task log(s) >= ${formatStorageBytes(health.largeTaskLogThresholdBytes)} (largest ${formatStorageBytes(health.largestTaskLog.bytes)}: ${rel}); consider pruning old brain logs.`
        : `storage: WARN ${health.largeTaskLogsCount} task log(s) >= ${formatStorageBytes(health.largeTaskLogThresholdBytes)} (largest ${formatStorageBytes(health.largestTaskLog.bytes)}: ${rel}) - agy LogProgress O(N^2) rewrite risk (update to agy >= 1.5.31).`,
    );
  }
  return lines;
}

export interface OptimizeAgyStorageOptions {
  dryRun?: boolean;
  protectIds?: ReadonlySet<string>;
  maxPageBytes?: number;
}

export interface AgyStorageOptimizeResult {
  dryRun: boolean;
  pagesCandidates: number;
  pagesOptimized: number;
  pagesBusy: number;
  pagesFailed: number;
  conversationBytesSaved: number;
  orphanedSummaryRows: number;
  orphanedFtsChunks: number;
  summariesDbBeforeBytes: number;
  summariesDbAfterBytes: number;
  summariesDbVacuumed: boolean;
  summariesDbVacuumSkippedBusy: boolean;
  orphanedProtoEntries: number;
  protoBeforeBytes: number;
  protoAfterBytes: number;
  orphanedBrainDirs: number;
  orphanedBrainBytes: number;
}

export function optimizeAgyStorage(
  baseDir = defaultAgyCliDir(),
  options: OptimizeAgyStorageOptions = {},
): AgyStorageOptimizeResult {
  const dryRun = options.dryRun ?? true;
  const protectIds = new Set(Array.from(options.protectIds ?? [], (id) => id.toLowerCase()));
  const maxPageBytes = options.maxPageBytes ?? Number.POSITIVE_INFINITY;

  const convDir = path.join(baseDir, "conversations");
  const liveIds = new Set<string>();
  const pageCandidates: string[] = [];

  if (existsSync(convDir)) {
    try {
      for (const file of readdirSync(convDir)) {
        if (!file.endsWith(".db")) continue;
        const cid = file.slice(0, -3);
        const full = path.join(convDir, file);
        try {
          if (!statSync(full).isFile()) continue;
        } catch {
          continue;
        }
        const lowerCid = cid.toLowerCase();
        liveIds.add(lowerCid);
        if (UUID_RE.test(cid) && !protectIds.has(lowerCid)) {
          const ps = readSqlitePageSize(full);
          if (ps !== undefined && ps > DEFAULT_TARGET_SQLITE_PAGE_SIZE) {
            pageCandidates.push(cid);
          }
        }
      }
    } catch {
      // Ignore unreadable dir.
    }
  }

  let pagesOptimized = 0;
  let pagesBusy = 0;
  let pagesFailed = 0;
  let conversationBytesSaved = 0;

  if (!dryRun) {
    for (const cid of pageCandidates) {
      const res = optimizeAgyConversationPageSize(cid, {
        conversationsDir: convDir,
        maxBytes: maxPageBytes,
      });
      if (res.status === "optimized") {
        pagesOptimized += 1;
        if (res.beforeBytes !== undefined && res.afterBytes !== undefined) {
          conversationBytesSaved += Math.max(0, res.beforeBytes - res.afterBytes);
        }
      } else if (res.status === "busy") {
        pagesBusy += 1;
      } else if (res.status === "error") {
        pagesFailed += 1;
      }
    }
  }

  // Orphaned summaries & FTS5 chunks in conversation_summaries.db
  const summariesDbPath = path.join(baseDir, "conversation_summaries.db");
  let orphanedSummaryRows = 0;
  let orphanedFtsChunks = 0;
  let summariesDbBeforeBytes = 0;
  let summariesDbAfterBytes = 0;
  let summariesDbVacuumed = false;
  let summariesDbVacuumSkippedBusy = false;

  if (existsSync(summariesDbPath)) {
    try {
      summariesDbBeforeBytes = statSync(summariesDbPath).size;
      summariesDbAfterBytes = summariesDbBeforeBytes;
      const db = new DatabaseSync(summariesDbPath, { readOnly: dryRun });
      try {
        db.exec("PRAGMA busy_timeout = 1000;");
        const rows = db
          .prepare("SELECT conversation_id FROM conversation_summaries")
          .all() as Array<{ conversation_id?: string }>;
        const orphanSummaryIds: string[] = [];
        for (const row of rows) {
          const cid = row.conversation_id?.trim();
          if (cid && !liveIds.has(cid.toLowerCase())) {
            orphanSummaryIds.push(cid.toLowerCase());
          }
        }
        orphanedSummaryRows = orphanSummaryIds.length;

        const orphanFtsRawIds: string[] = [];
        try {
          const ftsRows = db
            .prepare(
              "SELECT conversation_id, COUNT(*) AS cnt FROM conversations_fts GROUP BY conversation_id",
            )
            .all() as Array<{ conversation_id?: string; cnt?: number }>;
          for (const row of ftsRows) {
            const rawCid = row.conversation_id?.trim();
            if (rawCid && !liveIds.has(rawCid.toLowerCase())) {
              orphanFtsRawIds.push(rawCid);
              orphanedFtsChunks += Number(row.cnt ?? 0);
            }
          }
        } catch {
          // Optional FTS table.
        }

        const totalOrphanDeletes = orphanSummaryIds.length + orphanFtsRawIds.length;
        if (!dryRun && totalOrphanDeletes > 0) {
          db.exec("BEGIN IMMEDIATE;");
          try {
            if (orphanSummaryIds.length > 0) {
              const delSummary = db.prepare(
                "DELETE FROM conversation_summaries WHERE LOWER(conversation_id) = ?",
              );
              for (const cid of orphanSummaryIds) delSummary.run(cid);
              try {
                const delParents = db.prepare(
                  "DELETE FROM conversation_parents WHERE LOWER(conversation_id) = ? OR LOWER(parent_id) = ?",
                );
                for (const cid of orphanSummaryIds) delParents.run(cid, cid);
              } catch {
                // Optional parent-edge table.
              }
            }
            if (orphanFtsRawIds.length > 0) {
              try {
                const delFts = db.prepare("DELETE FROM conversations_fts WHERE conversation_id = ?");
                for (const rawCid of orphanFtsRawIds) delFts.run(rawCid);
              } catch {
                // Optional FTS table.
              }
            }
            db.exec("COMMIT;");
          } catch (err) {
            try {
              db.exec("ROLLBACK;");
            } catch {
              // Ignore rollback error.
            }
            throw err;
          }

          if (orphanFtsRawIds.length > 0) {
            try {
              db.exec("INSERT INTO conversations_fts(conversations_fts) VALUES('optimize');");
            } catch {
              // Non-FTS5 table or unsupported build.
            }
          }
        }

        if (!dryRun) {
          const freelistRow = db.prepare("PRAGMA freelist_count").get() as
            | { freelist_count?: number }
            | undefined;
          const freelistCount = freelistRow?.freelist_count ?? 0;
          if (totalOrphanDeletes > 0 || freelistCount > 0) {
            try {
              db.exec("PRAGMA busy_timeout = 0;");
              db.exec("VACUUM;");
              summariesDbVacuumed = true;
            } catch (err) {
              if (isSqliteBusyError(err)) {
                summariesDbVacuumSkippedBusy = true;
                try {
                  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
                } catch {
                  // Best-effort checkpoint.
                }
              }
            }
          }
        }
      } finally {
        db.close();
      }
      if (!dryRun) {
        summariesDbAfterBytes = statSync(summariesDbPath).size;
      }
    } catch {
      // Best-effort summary DB handling.
    }
  }

  // Orphaned entries in jetbox_summaries_proto.pb
  const summariesProtoPath = path.join(baseDir, "jetbox_summaries_proto.pb");
  let orphanedProtoEntries = 0;
  let protoBeforeBytes = 0;
  let protoAfterBytes = 0;
  if (existsSync(summariesProtoPath)) {
    if (dryRun) {
      try {
        const buf = readFileSync(summariesProtoPath);
        protoBeforeBytes = buf.length;
        protoAfterBytes = buf.length;
        const fields = parseTopLevelProtoFields(buf);
        if (fields) {
          for (const field of fields) {
            if (field.fieldNumber === 1 && field.wireType === 2 && field.body) {
              const key = extractMapEntryStringKey(field.body);
              if (key && !liveIds.has(key.toLowerCase())) {
                orphanedProtoEntries += 1;
              }
            }
          }
        }
      } catch {
        // Ignore.
      }
    } else {
      const stripped = stripOrphanedSummaryProtoEntries(summariesProtoPath, liveIds);
      orphanedProtoEntries = stripped.removed;
      protoBeforeBytes = stripped.beforeBytes;
      protoAfterBytes = stripped.afterBytes;
    }
  }

  // Orphaned UUID brain directories
  const brainDir = path.join(baseDir, "brain");
  let orphanedBrainDirs = 0;
  let orphanedBrainBytes = 0;
  if (existsSync(brainDir)) {
    try {
      for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
        if (liveIds.has(entry.name.toLowerCase())) continue;
        const full = path.join(brainDir, entry.name);
        orphanedBrainDirs += 1;
        orphanedBrainBytes += directoryBytesSafe(full);
        if (!dryRun) {
          try {
            rmSync(full, { recursive: true, force: true });
          } catch {
            // Best-effort removal.
          }
        }
      }
    } catch {
      // Ignore unreadable brain dir.
    }
  }

  return {
    dryRun,
    pagesCandidates: pageCandidates.length,
    pagesOptimized,
    pagesBusy,
    pagesFailed,
    conversationBytesSaved,
    orphanedSummaryRows,
    orphanedFtsChunks,
    summariesDbBeforeBytes,
    summariesDbAfterBytes,
    summariesDbVacuumed,
    summariesDbVacuumSkippedBusy,
    orphanedProtoEntries,
    protoBeforeBytes,
    protoAfterBytes,
    orphanedBrainDirs,
    orphanedBrainBytes,
  };
}

export function formatAgyStorageOptimizeReport(result: AgyStorageOptimizeResult): string {
  const mode = result.dryRun ? "dry-run" : "applied";
  const lines = [`agy storage optimize (${mode}):`];
  if (result.dryRun) {
    lines.push(
      `  32KB -> 4KB page candidates: ${result.pagesCandidates}`,
      `  orphaned summary rows: ${result.orphanedSummaryRows}, orphaned FTS chunks: ${result.orphanedFtsChunks} (summaries DB currently ${formatStorageBytes(result.summariesDbBeforeBytes)})`,
      `  orphaned proto entries: ${result.orphanedProtoEntries} (proto currently ${formatStorageBytes(result.protoBeforeBytes)})`,
      `  orphaned brain dirs: ${result.orphanedBrainDirs} (${formatStorageBytes(result.orphanedBrainBytes)})`,
    );
  } else {
    const sumDelta = Math.max(0, result.summariesDbBeforeBytes - result.summariesDbAfterBytes);
    const vacuumNote = result.summariesDbVacuumed
      ? "vacuumed"
      : result.summariesDbVacuumSkippedBusy
        ? "vacuum skipped (another agy process holds DB open; close agy processes and re-run to reclaim space)"
        : "no vacuum needed";
    lines.push(
      `  pages 32KB -> 4KB: ${result.pagesOptimized}/${result.pagesCandidates} optimized (${result.pagesBusy} busy/open, ${result.pagesFailed} failed, saved ${formatStorageBytes(result.conversationBytesSaved)})`,
      `  orphaned summaries/FTS removed: ${result.orphanedSummaryRows} rows, ${result.orphanedFtsChunks} FTS chunks (${formatStorageBytes(result.summariesDbBeforeBytes)} -> ${formatStorageBytes(result.summariesDbAfterBytes)}, -${formatStorageBytes(sumDelta)}, ${vacuumNote})`,
      `  orphaned proto entries removed: ${result.orphanedProtoEntries} (${formatStorageBytes(result.protoBeforeBytes)} -> ${formatStorageBytes(result.protoAfterBytes)})`,
      `  orphaned brain dirs removed: ${result.orphanedBrainDirs} (${formatStorageBytes(result.orphanedBrainBytes)})`,
    );
  }
  return lines.join("\n");
}
