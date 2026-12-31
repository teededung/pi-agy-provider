import { existsSync, mkdirSync, promises as fs, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { piConfigDir } from "./config.ts";
import {
  DEFAULT_SWEEP_BUSY_TIMEOUT_MS,
  bridgeDirStillExists,
  isBridgeWorkspaceUri,
  isPiToolsAgentName,
  splitAgyTrajectoryBridgeMetadata,
  stripAgySummaryBridgeMetadata,
  stripAgyTrajectoryBridgeMetadata,
  stripBridgeMetadataFromJsonCache,
  stripBridgeMetadataFromSummariesRow,
  sweepStalePiToolsConversations,
  sweepStalePiToolsConversationsDetailed,
  type SweepPiToolsDetailedResult,
  type SweepPiToolsOptions,
} from "./pi-tools-sweep.mjs";
import { PI_TOOLS_AGENT_DESCRIPTION } from "./prompt.ts";
import { getEagerPiBridgeTools, PI_TOOLS_AGENT_NATIVE_TOOLS } from "./pi-tools-agent.ts";
import { removeIdsFromSummaryProto } from "./storage-hygiene.ts";
import { collectSwarmMemberConversationIds } from "./swarm.ts";

export {
  isPiToolsAgentName,
  stripAgySummaryBridgeMetadata,
  stripAgyTrajectoryBridgeMetadata,
  sweepStalePiToolsConversations,
  sweepStalePiToolsConversationsDetailed,
  type SweepPiToolsDetailedResult,
  type SweepPiToolsOptions,
};

export interface SessionTitleSyncProbe {
  sessionId: string;
  conversationId?: string;
  explicitName?: string;
  leafId?: string;
  entryCount?: number;
}

export interface SessionTitleSyncSnapshot {
  synced?: {
    sessionId: string;
    conversationId: string;
    explicitName?: string;
    titleKey: string;
  };
  noTitle?: {
    sessionId: string;
    leafId: string;
    entryCount?: number;
  };
}

/**
 * O(1) gate in front of `syncSessionNameToAgy` so the 2s poll and exit path
 * never clone/scan `sessionManager.getEntries()` when the active conversation's
 * title is already current.
 */
export class SessionTitleSyncGate {
  #synced?: SessionTitleSyncSnapshot["synced"];
  #noTitle?: SessionTitleSyncSnapshot["noTitle"];

  get titleKey(): string | undefined {
    return this.#synced?.titleKey;
  }

  snapshot(): SessionTitleSyncSnapshot {
    return {
      ...(this.#synced ? { synced: { ...this.#synced } } : {}),
      ...(this.#noTitle ? { noTitle: { ...this.#noTitle } } : {}),
    };
  }

  restore(snapshot: SessionTitleSyncSnapshot | undefined): void {
    this.#synced = snapshot?.synced ? { ...snapshot.synced } : undefined;
    this.#noTitle = snapshot?.noTitle ? { ...snapshot.noTitle } : undefined;
  }

  shouldSkip(probe: SessionTitleSyncProbe): boolean {
    const explicit = probe.explicitName?.trim() || undefined;
    if (
      probe.conversationId &&
      this.#synced &&
      this.#synced.sessionId === probe.sessionId &&
      this.#synced.conversationId === probe.conversationId &&
      this.#synced.explicitName === explicit
    ) {
      return true;
    }
    if (
      !explicit &&
      this.#noTitle &&
      this.#noTitle.sessionId === probe.sessionId &&
      probe.entryCount !== undefined &&
      this.#noTitle.entryCount === probe.entryCount &&
      this.#noTitle.leafId === (probe.leafId ?? "")
    ) {
      return true;
    }
    return false;
  }

  markSynced(state: {
    sessionId: string;
    conversationId: string;
    explicitName?: string;
    titleKey: string;
  }): void {
    this.#synced = {
      sessionId: state.sessionId,
      conversationId: state.conversationId,
      explicitName: state.explicitName?.trim() || undefined,
      titleKey: state.titleKey,
    };
    this.#noTitle = undefined;
  }

  markNoTitle(state: { sessionId: string; leafId?: string; entryCount?: number }): void {
    this.#noTitle = {
      sessionId: state.sessionId,
      leafId: state.leafId ?? "",
      entryCount: state.entryCount,
    };
  }

  reset(): void {
    this.#synced = undefined;
    this.#noTitle = undefined;
  }
}

export const AGY_METADATA_MAX_BYTES = 5 * 1024 * 1024;

export interface AgyConversationMetadata {
  id: string;
  title?: string;
  preview?: string;
  numSteps?: number;
  updatedAt?: string;
  workspaceUris: string[];
  agentName?: string;
}

export type AgyMetadataStatus = "ok" | "missing" | "oversized" | "invalid" | "unreadable";

export interface AgyMetadataResult {
  status: AgyMetadataStatus;
  metadata?: AgyConversationMetadata;
}

export function agyConversationMetadataPath(homeDirectory = os.homedir()): string {
  return path.join(
    homeDirectory,
    ".gemini",
    "antigravity-cli",
    "cache",
    "conversation_metadata.json",
  );
}

/**
 * Fast read-only lookup of a conversation's native `agy` step count (same
 * figure shown in `agy /resume`), using the primary-key index on
 * `conversations/<id>.db` (`MAX(idx) + 1`) with fallback to
 * `conversation_summaries.db` (`step_count`). Never writes to WAL.
 */
export function readAgyConversationStepCount(
  conversationId: string | undefined,
  homeDirectory = os.homedir(),
): number | undefined {
  if (!conversationId || !/^[0-9a-f-]{36}$/i.test(conversationId)) return undefined;
  const baseDir = path.join(homeDirectory, ".gemini", "antigravity-cli");

  const convDbPath = path.join(baseDir, "conversations", `${conversationId}.db`);
  if (existsSync(convDbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(convDbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 150;");
      const row = db
        .prepare("SELECT COALESCE(MAX(idx) + 1, 0) AS steps FROM steps")
        .get() as { steps?: unknown } | undefined;
      if (typeof row?.steps === "number" && Number.isSafeInteger(row.steps) && row.steps > 0) {
        return row.steps;
      }
    } catch {
      // Fall back to conversation_summaries.db
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  const summariesDbPath = path.join(baseDir, "conversation_summaries.db");
  if (existsSync(summariesDbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(summariesDbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 150;");
      const row = db
        .prepare("SELECT step_count FROM conversation_summaries WHERE conversation_id = ?")
        .get(conversationId) as { step_count?: unknown } | undefined;
      if (
        typeof row?.step_count === "number" &&
        Number.isSafeInteger(row.step_count) &&
        row.step_count > 0
      ) {
        return row.step_count;
      }
    } catch {
      // Best-effort
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function validTimestamp(value: unknown): string | undefined {
  const timestamp = boundedString(value, 128);
  return timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : undefined;
}

export function parseAgyConversationMetadata(
  value: unknown,
  conversationId: string,
): AgyConversationMetadata | undefined {
  const root = record(value);
  const conversations = record(root?.conversations);
  const raw = record(conversations?.[conversationId]);
  const summary = record(raw?.summary) ?? raw;
  if (!summary) return undefined;
  const id = boundedString(summary.ID, 256) ?? boundedString(summary.id, 256);
  if (!id || id !== conversationId) return undefined;

  const numSteps = summary.NumSteps;
  const workspaceUris = Array.isArray(summary.WorkspaceURIs)
    ? summary.WorkspaceURIs.slice(0, 32)
        .map((uri) => boundedString(uri, 4_096))
        .filter((uri): uri is string => uri !== undefined)
    : [];
  return {
    id,
    title: boundedString(summary.Title, 512),
    preview: boundedString(summary.Preview, 2_048),
    numSteps:
      Number.isSafeInteger(numSteps) && (numSteps as number) >= 0
        ? (numSteps as number)
        : undefined,
    updatedAt: validTimestamp(summary.UpdatedAt),
    workspaceUris,
    agentName: boundedString(summary.AgentName, 256),
  };
}

export async function readAgyConversationMetadata(
  conversationId: string,
  options: { file?: string; maxBytes?: number } = {},
): Promise<AgyMetadataResult> {
  const file = options.file ?? agyConversationMetadataPath();
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    return {
      status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
    };
  }
  if (!stat.isFile()) return { status: "unreadable" };
  if (stat.size > (options.maxBytes ?? AGY_METADATA_MAX_BYTES)) return { status: "oversized" };

  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, "r");
    const limit = options.maxBytes ?? AGY_METADATA_MAX_BYTES;
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > limit) return { status: "oversized" };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total));
    } catch {
      return { status: "invalid" };
    }
    const parsed = JSON.parse(text) as unknown;
    const metadata = parseAgyConversationMetadata(parsed, conversationId);
    return metadata ? { status: "ok", metadata } : { status: "invalid" };
  } catch (error) {
    return {
      status: error instanceof SyntaxError ? "invalid" : "unreadable",
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function escapePbtxtString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let n = value >>> 0;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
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

function patchProtobufTitleField(buf: Buffer, newTitle: string, patchNestedField15 = false): Buffer {
  const titleBytes = Buffer.from(newTitle, "utf-8");
  const chunks: Buffer[] = [];
  let offset = 0;
  let sawField1 = false;

  while (offset < buf.length) {
    const fieldStart = offset;
    const tagInfo = readVarint(buf, offset);
    if (!tagInfo) return buf;
    const tag = tagInfo.value;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    offset = tagInfo.next;

    if (wireType === 0) {
      const val = readVarint(buf, offset);
      if (!val) return buf;
      offset = val.next;
      chunks.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return buf;
      offset += 8;
      chunks.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return buf;
      offset += 4;
      chunks.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 2) {
      const lenInfo = readVarint(buf, offset);
      if (!lenInfo || lenInfo.next + lenInfo.value > buf.length) return buf;
      const bodyStart = lenInfo.next;
      const bodyEnd = bodyStart + lenInfo.value;
      offset = bodyEnd;
      if (fieldNumber === 1) {
        sawField1 = true;
        chunks.push(encodeVarint((1 << 3) | 2), encodeVarint(titleBytes.length), titleBytes);
      } else if (patchNestedField15 && fieldNumber === 15) {
        const patchedNested = patchProtobufTitleField(buf.subarray(bodyStart, bodyEnd), newTitle, false);
        chunks.push(
          encodeVarint((15 << 3) | 2),
          encodeVarint(patchedNested.length),
          patchedNested,
        );
      } else {
        chunks.push(buf.subarray(fieldStart, bodyEnd));
      }
    } else {
      return buf;
    }
  }

  if (!sawField1) {
    chunks.unshift(encodeVarint((1 << 3) | 2), encodeVarint(titleBytes.length), titleBytes);
  }
  return Buffer.concat(chunks);
}

/**
 * Sync a Pi session name to agy's local conversation title stores:
 * 1. `~/.gemini/antigravity-cli/annotations/<conversationId>.pbtxt`
 * 2. `~/.gemini/antigravity-cli/conversation_summaries.db` (`title` + `raw_summary`)
 * 3. `~/.gemini/antigravity-cli/cache/conversation_metadata.json` (`summary.Title`)
 */
export async function syncAgyConversationTitle(
  conversationId: string,
  title: string,
  homeDirectory = os.homedir(),
): Promise<boolean> {
  const normalized = title.replace(/[\r\n\t]+/g, " ").trim().slice(0, 512);
  if (!conversationId || !normalized) return false;

  const baseDir = path.join(homeDirectory, ".gemini", "antigravity-cli");
  let updated = false;

  // 1. Update annotations/<conversationId>.pbtxt
  try {
    const annotationsDir = path.join(baseDir, "annotations");
    await fs.mkdir(annotationsDir, { recursive: true });
    const pbtxtPath = path.join(annotationsDir, `${conversationId}.pbtxt`);
    let existing = "";
    try {
      existing = await fs.readFile(pbtxtPath, "utf-8");
    } catch {
      existing = "";
    }
    const escaped = `title:"${escapePbtxtString(normalized)}"`;
    const nextPbtxt = /title\s*:\s*"(?:\\.|[^"\\])*"/.test(existing)
      ? existing.replace(/title\s*:\s*"(?:\\.|[^"\\])*"/, escaped)
      : existing.trim()
        ? `${escaped}\n${existing.trim()}`
        : escaped;
    if (nextPbtxt !== existing) {
      await fs.writeFile(pbtxtPath, nextPbtxt, "utf-8");
    }
    updated = true;
  } catch {
    // Best-effort
  }

  // 2. Update conversation_summaries.db (both `title` and `raw_summary` protobuf)
  //    in-process via DatabaseSync, skipping redundant writes & expensive FTS5
  //    re-indexing when the stored title and protobuf already match `normalized`.
  const dbPath = path.join(baseDir, "conversation_summaries.db");
  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 2000;");
      const row = db
        .prepare("SELECT title, raw_summary FROM conversation_summaries WHERE conversation_id = ?")
        .get(conversationId) as { title?: string; raw_summary?: Uint8Array | null } | undefined;
      if (row) {
        const titleChanged = (row.title ?? "") !== normalized;
        let nextBlob: Buffer | undefined;
        let blobChanged = false;
        if (row.raw_summary && row.raw_summary.byteLength > 0) {
          const currentBuf = Buffer.from(row.raw_summary);
          const patched = patchProtobufTitleField(currentBuf, normalized, true);
          if (!patched.equals(currentBuf)) {
            nextBlob = patched;
            blobChanged = true;
          }
        }
        if (titleChanged || blobChanged) {
          if (nextBlob) {
            db.prepare(
              "UPDATE conversation_summaries SET title = ?, raw_summary = ? WHERE conversation_id = ?",
            ).run(normalized, nextBlob, conversationId);
          } else {
            db.prepare(
              "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?",
            ).run(normalized, conversationId);
          }
        }
        // Only update conversations_fts when the title actually changed so
        // no-op startup syncs do not force FTS5 to re-index large transcripts.
        if (titleChanged) {
          try {
            db.prepare(
              "UPDATE conversations_fts SET title = ? WHERE LOWER(conversation_id) = ? AND title != ?",
            ).run(normalized, conversationId.toLowerCase(), normalized);
          } catch {
            // Optional FTS table on older agy versions
          }
        }
      }
      updated = true;
    } catch {
      // Best-effort
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  // 3. Update cache/conversation_metadata.json if present (or touch .db so agy refreshes cache)
  try {
    const metadataPath = agyConversationMetadataPath(homeDirectory);
    const text = await fs.readFile(metadataPath, "utf-8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const conversations = record(parsed.conversations);
    const entry = record(conversations?.[conversationId]);
    const summary = record(entry?.summary) ?? entry;
    if (summary) {
      if (summary.Title !== normalized) {
        summary.Title = normalized;
        await fs.writeFile(metadataPath, JSON.stringify(parsed), "utf-8");
      }
    } else {
      // Touch conversations/<id>.db so agy's summary cache fills this conversation with the new pbtxt title
      const convDbPath = path.join(baseDir, "conversations", `${conversationId}.db`);
      const now = new Date();
      await fs.utimes(convDbPath, now, now).catch(() => {});
    }
  } catch {
    // Best-effort
  }

  return updated;
}

/**
 * Extract all Antigravity conversation IDs (`conversationId` UUIDs) referenced in a
 * Pi session `.jsonl` file on disk.
 */
export function extractAgyConversationIdsFromSessionFile(
  sessionFilePath: string | undefined,
): string[] {
  if (!sessionFilePath || !existsSync(sessionFilePath)) return [];
  const ownedIds = new Set<string>();
  const unscopedIds = new Set<string>();
  let headerSessionId: string | undefined;
  let sawScopedEntry = false;

  try {
    const content = readFileSync(sessionFilePath, "utf-8");
    const lines = content.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = record(JSON.parse(line));
        if (!parsed) continue;
        if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id.trim()) {
          headerSessionId = parsed.id.trim();
          continue;
        }
        if (
          parsed.type === "custom" &&
          (parsed.customType === "pi-agy-conversation-state" ||
            parsed.customType === "pi-antigravity-conversation-state")
        ) {
          const data = record(parsed.data);
          const cid = typeof data?.conversationId === "string" ? data.conversationId.trim() : "";
          const entrySessionId =
            typeof data?.sessionId === "string" ? data.sessionId.trim() : undefined;
          if (entrySessionId) {
            sawScopedEntry = true;
          }
          if (cid && /^[0-9a-f-]{36}$/i.test(cid)) {
            if (entrySessionId) {
              if (!headerSessionId || entrySessionId === headerSessionId) {
                ownedIds.add(cid.toLowerCase());
              }
            } else {
              unscopedIds.add(cid.toLowerCase());
            }
          }
        }
      } catch {
        // Fallback for non-JSONL or malformed lines
      }
    }

    if (ownedIds.size === 0 && !sawScopedEntry && !headerSessionId) {
      const regex =
        /"conversationId"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        if (match[1]) unscopedIds.add(match[1].toLowerCase());
      }
    }
  } catch {
    // Best-effort
  }

  return Array.from(ownedIds.size > 0 || sawScopedEntry ? ownedIds : unscopedIds);
}

/**
 * Remove an agy conversation and all its descendant subagent conversations
 * completely from disk (`conversations/<id>.db*`, `annotations/<id>.pbtxt`,
 * `presence/<id>.lock`, `implicit/<id>.pb`, `brain/<id>`,
 * `conversation_summaries.db`, `cache/conversation_metadata.json`, and
 * `cache/last_conversations.json`) so it never pollutes `agy -c` / `agy --resume`.
 */
export async function deleteDisposableAgyConversation(
  conversationId: string | undefined,
  homeDirectory = os.homedir(),
): Promise<void> {
  if (!conversationId || !/^[0-9a-f-]{36}$/i.test(conversationId)) return;
  const baseDir = path.join(homeDirectory, ".gemini", "antigravity-cli");
  const dbPath = path.join(baseDir, "conversation_summaries.db");

  const idsToDelete = new Set<string>();
  const queue: string[] = [conversationId.toLowerCase()];

  let summaryDb: DatabaseSync | undefined;
  if (existsSync(dbPath)) {
    try {
      summaryDb = new DatabaseSync(dbPath);
      summaryDb.exec("PRAGMA busy_timeout = 2000;");
    } catch {
      summaryDb = undefined;
    }
  }

  try {
    while (queue.length > 0 && idsToDelete.size < 256) {
      const current = queue.shift()!;
      if (idsToDelete.has(current)) continue;
      idsToDelete.add(current);

      const subagentsDir = path.join(baseDir, "brain", current, ".system_generated", "subagents");
      try {
        const files = await fs.readdir(subagentsDir);
        for (const file of files) {
          if (!file.endsWith(".json")) continue;
          const stem = file.slice(0, -5).toLowerCase();
          if (/^[0-9a-f-]{36}$/i.test(stem) && !idsToDelete.has(stem)) {
            queue.push(stem);
          }
          try {
            const raw = await fs.readFile(path.join(subagentsDir, file), "utf-8");
            const parsed = record(JSON.parse(raw));
            const childId =
              typeof parsed?.conversationId === "string"
                ? parsed.conversationId.trim().toLowerCase()
                : undefined;
            if (childId && /^[0-9a-f-]{36}$/i.test(childId) && !idsToDelete.has(childId)) {
              queue.push(childId);
            }
          } catch {
            // Ignore malformed subagent JSON
          }
        }
      } catch {
        // No subagents directory for this conversation
      }

      const swarmChildren = await collectSwarmMemberConversationIds(
        current,
        path.join(baseDir, "brain"),
      ).catch(() => []);
      for (const childId of swarmChildren) {
        if (!idsToDelete.has(childId)) queue.push(childId);
      }

      if (summaryDb) {
        try {
          const rows = summaryDb
            .prepare(
              "SELECT conversation_id FROM conversation_summaries WHERE LOWER(parent_conversation_id) = ?",
            )
            .all(current) as Array<{ conversation_id?: string }>;
          for (const row of rows) {
            const childId = row.conversation_id?.trim().toLowerCase();
            if (childId && /^[0-9a-f-]{36}$/i.test(childId) && !idsToDelete.has(childId)) {
              queue.push(childId);
            }
          }
        } catch {
          // Best-effort
        }
        try {
          const parentRows = summaryDb
            .prepare("SELECT conversation_id FROM conversation_parents WHERE LOWER(parent_id) = ?")
            .all(current) as Array<{ conversation_id?: string }>;
          for (const row of parentRows) {
            const childId = row.conversation_id?.trim().toLowerCase();
            if (childId && /^[0-9a-f-]{36}$/i.test(childId) && !idsToDelete.has(childId)) {
              queue.push(childId);
            }
          }
        } catch {
          // Optional table on older agy versions
        }
      }
    }

    if (summaryDb) {
      try {
        const deleteById = summaryDb.prepare(
          "DELETE FROM conversation_summaries WHERE LOWER(conversation_id) = ?",
        );
        for (const cid of idsToDelete) {
          deleteById.run(cid);
        }
      } catch {
        // Best-effort
      }
      try {
        const deleteByParent = summaryDb.prepare(
          "DELETE FROM conversation_summaries WHERE LOWER(parent_conversation_id) = ?",
        );
        for (const cid of idsToDelete) {
          deleteByParent.run(cid);
        }
      } catch {
        // Optional column on older/minimal test tables
      }
      try {
        const deleteFts = summaryDb.prepare(
          "DELETE FROM conversations_fts WHERE LOWER(conversation_id) = ?",
        );
        for (const cid of idsToDelete) {
          deleteFts.run(cid);
        }
      } catch {
        // Optional FTS table on older agy versions
      }
      try {
        const deleteParentEdge = summaryDb.prepare(
          "DELETE FROM conversation_parents WHERE LOWER(conversation_id) = ? OR LOWER(parent_id) = ?",
        );
        for (const cid of idsToDelete) {
          deleteParentEdge.run(cid, cid);
        }
      } catch {
        // Optional parent-edge table on older agy versions
      }
    }
  } finally {
    try {
      summaryDb?.close();
    } catch {
      // Ignore close errors
    }
  }

  const removals: string[] = [];
  for (const cid of idsToDelete) {
    detachedTrajectoryBridgeFields.delete(cid);
    removals.push(
      path.join(baseDir, "conversations", `${cid}.db`),
      path.join(baseDir, "conversations", `${cid}.db-wal`),
      path.join(baseDir, "conversations", `${cid}.db-shm`),
      path.join(baseDir, "conversations_precompact", `${cid}.db`),
      path.join(baseDir, "conversations_precompact", `${cid}.db-wal`),
      path.join(baseDir, "conversations_precompact", `${cid}.db-shm`),
      path.join(baseDir, "annotations", `${cid}.pbtxt`),
      path.join(baseDir, "presence", `${cid}.lock`),
      path.join(baseDir, "implicit", `${cid}.pb`),
      path.join(baseDir, "brain", cid),
    );
  }
  await Promise.all(
    removals.map((target) => fs.rm(target, { recursive: true, force: true }).catch(() => {})),
  );

  // Also strip deleted conversation IDs from jetbox_summaries_proto.pb so
  // deleted disposable sessions never bloat agy's periodic summary flushes.
  try {
    removeIdsFromSummaryProto(path.join(baseDir, "jetbox_summaries_proto.pb"), idsToDelete);
  } catch {
    // Best-effort
  }

  const metadataPath = agyConversationMetadataPath(homeDirectory);
  if (existsSync(metadataPath)) {
    try {
      const parsed = JSON.parse(readFileSync(metadataPath, "utf-8")) as Record<string, unknown>;
      const conversations = record(parsed.conversations);
      if (conversations) {
        let changed = false;
        for (const key of Object.keys(conversations)) {
          if (idsToDelete.has(key.toLowerCase())) {
            delete conversations[key];
            changed = true;
          }
        }
        if (changed) {
          writeFileSync(metadataPath, JSON.stringify(parsed), "utf-8");
        }
      }
    } catch {
      // Best-effort
    }
  }

  const lastConversationsPath = path.join(baseDir, "cache", "last_conversations.json");
  if (existsSync(lastConversationsPath)) {
    try {
      const parsed = record(JSON.parse(readFileSync(lastConversationsPath, "utf-8")));
      if (parsed) {
        let changed = false;
        for (const [workspaceKey, mappedId] of Object.entries(parsed)) {
          const idLower = typeof mappedId === "string" ? mappedId.toLowerCase() : "";
          const deadBridgeDir =
            isBridgeWorkspaceUri(workspaceKey) && !bridgeDirStillExists(workspaceKey);
          if ((idLower && idsToDelete.has(idLower)) || deadBridgeDir) {
            delete parsed[workspaceKey];
            changed = true;
          }
        }
        if (changed) {
          writeFileSync(lastConversationsPath, JSON.stringify(parsed, null, 2), "utf-8");
        }
      }
    } catch {
      // Best-effort
    }
  }
}

/**
 * Clean up all Antigravity conversations linked to a Pi session `.jsonl` file.
 */
export async function deleteAgyConversationsForSessionFile(
  sessionFilePath: string | undefined,
  homeDirectory = os.homedir(),
): Promise<string[]> {
  const ids = extractAgyConversationIdsFromSessionFile(sessionFilePath);
  for (const id of ids) {
    await deleteDisposableAgyConversation(id, homeDirectory);
  }
  return ids;
}

const SYNTHETIC_AGY_TITLE_RE =
  /^<(?:session_instructions|restored_session_context|system_instruction|USER_REQUEST)\b/i;

/**
 * Returns true when an Antigravity title is missing/empty or shows one of
 * `pi-agy-provider`'s opening prompt wrapper tags (e.g. `<session_instructions>`).
 */
export function isSyntheticAgyTitle(title: string | undefined): boolean {
  const trimmed = title?.trim();
  if (!trimmed) return true;
  return SYNTHETIC_AGY_TITLE_RE.test(trimmed);
}

function extractUserMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const rec = record(block);
    if (rec?.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function sanitizeFallbackTitleText(raw: string, maxLength: number): string | undefined {
  const stripped = raw
    .replace(/<session_instructions>[\s\S]*?<\/session_instructions>/gi, "\n")
    .replace(/<restored_session_context>[\s\S]*?<\/restored_session_context>/gi, "\n")
    .replace(/<system_instruction>[\s\S]*?<\/system_instruction>/gi, "\n")
    .replace(/<\/?USER_REQUEST>/gi, "\n")
    .replace(/\[\[image\d*\]\]\([^)]*\)/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ");

  for (const rawLine of stripped.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/\s+/g, " ").trim();
    if (!cleaned || isSyntheticAgyTitle(cleaned)) continue;
    const chars = Array.from(cleaned);
    if (chars.length <= maxLength) return cleaned;
    const budget = Math.max(1, maxLength - 3);
    return `${chars.slice(0, budget).join("").trimEnd()}...`;
  }
  return undefined;
}

/**
 * Derive a clean single-line fallback Antigravity title from the first real
 * user message in a Pi session when the session has not been explicitly named
 * with `/name`. Prevents `agy` native from displaying `<session_instructions>`.
 */
export function deriveFallbackAgyConversationTitle(
  entries: readonly unknown[] | undefined,
  maxLength = 80,
): string | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (const rawEntry of entries) {
    const parsed = record(rawEntry);
    if (parsed?.type !== "message") continue;
    const msg = record(parsed.message);
    if (msg?.role !== "user") continue;
    const text = extractUserMessageText(msg.content);
    if (!text) continue;
    const candidate = sanitizeFallbackTitleText(text, maxLength);
    if (candidate) return candidate;
  }
  return undefined;
}

function parsePbtxtTitle(text: string): string | undefined {
  const match = text.match(/title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!match?.[1]) return undefined;
  return match[1].replace(/\\(["\\])/g, "$1").trim() || undefined;
}

/**
 * Returns true only when `conversationId` currently has no real native/F2 title
 * (missing, empty, or synthetic wrapper tag like `<session_instructions>`).
 * Ensures unnamed Pi sessions never clobber titles renamed in `agy` or
 * auto-generated cleanly by Antigravity.
 */
export async function shouldApplyFallbackAgyTitle(
  conversationId: string,
  homeDirectory = os.homedir(),
): Promise<boolean> {
  const cleanId = conversationId?.trim();
  if (!cleanId) return false;
  const baseDir = path.join(homeDirectory, ".gemini", "antigravity-cli");

  try {
    const pbtxtPath = path.join(baseDir, "annotations", `${cleanId}.pbtxt`);
    const pbtxt = await fs.readFile(pbtxtPath, "utf-8");
    const pbtxtTitle = parsePbtxtTitle(pbtxt);
    if (pbtxtTitle && !isSyntheticAgyTitle(pbtxtTitle)) {
      return false;
    }
  } catch {
    // Missing or unreadable pbtxt; check SQLite summary next
  }

  const dbPath = path.join(baseDir, "conversation_summaries.db");
  if (existsSync(dbPath)) {
    let summaryDb: DatabaseSync | undefined;
    try {
      summaryDb = new DatabaseSync(dbPath, { readOnly: true });
      summaryDb.exec("PRAGMA busy_timeout = 1000;");
      const row = summaryDb
        .prepare("SELECT title FROM conversation_summaries WHERE LOWER(conversation_id) = ?")
        .get(cleanId.toLowerCase()) as { title?: unknown } | undefined;
      const dbTitle = typeof row?.title === "string" ? row.title.trim() : undefined;
      if (dbTitle && !isSyntheticAgyTitle(dbTitle)) {
        return false;
      }
    } catch {
      // Best-effort
    } finally {
      try {
        summaryDb?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  return true;
}

/**
 * Format an Antigravity conversation title from a Pi session name and its
 * 1-based chronological sequence within that Pi session:
 * - sequence 1: `"auto @hoiphuc"`
 * - sequence 2+: `"auto @hoiphuc (2)"`, `"auto @hoiphuc (3)"`, ...
 */
export function formatAgyConversationTitle(baseTitle: string, sequence: number): string {
  const normalized = baseTitle.replace(/[\r\n\t]+/g, " ").trim();
  if (!normalized) return "";
  return sequence > 1 ? `${normalized} (${sequence})` : normalized;
}

/**
 * Determine the 1-based chronological sequence number of `conversationId` among
 * all Antigravity conversations owned by `sessionId` in the given Pi session
 * entries. If `conversationId` is brand new (not yet appended to `entries`), it
 * receives `ownedCount + 1`.
 */
export function resolveAgyConversationSequence(
  entries: readonly unknown[] | undefined,
  sessionId: string | undefined,
  conversationId: string,
): number {
  const target = conversationId.trim().toLowerCase();
  if (!target || !Array.isArray(entries)) return 1;
  const normalizedSessionId = sessionId?.trim() || undefined;
  const ownedIds: string[] = [];
  const ownedSet = new Set<string>();
  const unscopedIds: string[] = [];
  const unscopedSet = new Set<string>();
  let sawScopedEntry = false;

  for (const rawEntry of entries) {
    const parsed = record(rawEntry);
    if (!parsed) continue;
    if (
      parsed.type !== "custom" ||
      (parsed.customType !== "pi-agy-conversation-state" &&
        parsed.customType !== "pi-antigravity-conversation-state")
    ) {
      continue;
    }
    const data = record(parsed.data);
    const cid = typeof data?.conversationId === "string" ? data.conversationId.trim().toLowerCase() : "";
    if (!cid || !/^[0-9a-f-]{36}$/i.test(cid)) continue;
    const entrySessionId =
      typeof data?.sessionId === "string" && data.sessionId.trim() ? data.sessionId.trim() : undefined;
    if (entrySessionId) {
      sawScopedEntry = true;
      if (!normalizedSessionId || entrySessionId === normalizedSessionId) {
        if (!ownedSet.has(cid)) {
          ownedSet.add(cid);
          ownedIds.push(cid);
        }
      }
    } else if (!unscopedSet.has(cid)) {
      unscopedSet.add(cid);
      unscopedIds.push(cid);
    }
  }

  const list = ownedIds.length > 0 || sawScopedEntry ? ownedIds : unscopedIds;
  const existingIndex = list.indexOf(target);
  return existingIndex >= 0 ? existingIndex + 1 : list.length + 1;
}

/**
 * Sync a session title to all Antigravity conversations linked to a Pi session `.jsonl` file,
 * numbering subsequent conversations (`Title`, `Title (2)`, `Title (3)`, ...) when a single
 * Pi session spans multiple native `agy` conversations.
 */
export async function renameAgyConversationsForSessionFile(
  sessionFilePath: string | undefined,
  title: string,
  homeDirectory = os.homedir(),
): Promise<string[]> {
  const normalized = title.replace(/[\r\n\t]+/g, " ").trim();
  if (!normalized) return [];
  const ids = extractAgyConversationIdsFromSessionFile(sessionFilePath);
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!;
    const effectiveTitle = formatAgyConversationTitle(normalized, i + 1);
    if (await syncAgyConversationTitle(id, effectiveTitle, homeDirectory)) {
      detachAgyConversationBridgeMetadata(id, homeDirectory);
    }
  }
  return ids;
}

const PI_TOOLS_AGENT_MARKER = Buffer.from("pi-tools-", "utf-8");
const BRIDGE_PATH_MARKER = Buffer.from("/antigravity/bridges/", "utf-8");

const detachedTrajectoryBridgeFields = new Map<string, Buffer>();
const BROKEN_SOURCELESS_TOOL_FIELD = Buffer.from("\x1a\x10\x0a\x0egenerate_image", "binary");

function rememberDetachedBridgeFields(conversationId: string, fields: Buffer): void {
  if (fields.length === 0 || fields.includes(BROKEN_SOURCELESS_TOOL_FIELD)) return;
  detachedTrajectoryBridgeFields.delete(conversationId);
  detachedTrajectoryBridgeFields.set(conversationId, fields);
  while (detachedTrajectoryBridgeFields.size > 64) {
    const oldest = detachedTrajectoryBridgeFields.keys().next().value;
    if (!oldest) break;
    detachedTrajectoryBridgeFields.delete(oldest);
  }
}

function pbVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function pbBytesField(fieldNumber: number, payload: string | Uint8Array): Buffer {
  const bytes =
    typeof payload === "string"
      ? Buffer.from(payload, "utf-8")
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function readPbFields(
  buf: Buffer,
): Array<{ fieldNumber: number; wireType: number; bytes?: Buffer; varint?: number }> | undefined {
  const fields: Array<{ fieldNumber: number; wireType: number; bytes?: Buffer; varint?: number }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const tagInfo = readVarint(buf, offset);
    if (!tagInfo) return undefined;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;
    offset = tagInfo.next;
    if (wireType === 0) {
      const val = readVarint(buf, offset);
      if (!val) return undefined;
      offset = val.next;
      fields.push({ fieldNumber, wireType, varint: val.value });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return undefined;
      offset += 8;
      fields.push({ fieldNumber, wireType });
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return undefined;
      offset += 4;
      fields.push({ fieldNumber, wireType });
    } else if (wireType === 2) {
      const lenInfo = readVarint(buf, offset);
      if (!lenInfo || lenInfo.next + lenInfo.value > buf.length) return undefined;
      const bytes = buf.subarray(lenInfo.next, lenInfo.next + lenInfo.value);
      offset = lenInfo.next + lenInfo.value;
      fields.push({ fieldNumber, wireType, bytes });
    } else {
      return undefined;
    }
  }
  return fields;
}

function extractMcpServerEagerToolsFromTrajectoryFields(fields: Buffer): Set<string>[] | undefined {
  const topLevel = readPbFields(fields);
  if (!topLevel) return undefined;
  const f18Bodies: Buffer[] = [];
  for (const field of topLevel) {
    if (field.wireType !== 2 || !field.bytes) continue;
    if (field.fieldNumber === 4) {
      const f4 = readPbFields(field.bytes);
      if (!f4) return undefined;
      for (const inner of f4) {
        if (inner.fieldNumber !== 7 || inner.wireType !== 2 || !inner.bytes) continue;
        const f7 = readPbFields(inner.bytes);
        if (!f7) return undefined;
        for (const maybe18 of f7) {
          if (maybe18.fieldNumber === 18 && maybe18.wireType === 2 && maybe18.bytes) {
            f18Bodies.push(maybe18.bytes);
          }
        }
      }
    } else if (field.fieldNumber === 10) {
      const f10 = readPbFields(field.bytes);
      if (!f10) return undefined;
      for (const inner of f10) {
        if (inner.fieldNumber === 18 && inner.wireType === 2 && inner.bytes) {
          f18Bodies.push(inner.bytes);
        }
      }
    }
  }

  const serverEagerSets: Set<string>[] = [];
  for (const f18Body of f18Bodies) {
    const f18 = readPbFields(f18Body);
    if (!f18) return undefined;
    for (const part of f18) {
      if (part.fieldNumber !== 4 || part.wireType !== 2 || !part.bytes) continue;
      const f4 = readPbFields(part.bytes);
      if (!f4) return undefined;
      for (const serverEntry of f4) {
        if (serverEntry.fieldNumber !== 3 || serverEntry.wireType !== 2 || !serverEntry.bytes) {
          continue;
        }
        const entryFields = readPbFields(serverEntry.bytes);
        if (!entryFields) return undefined;
        for (const spec of entryFields) {
          if (spec.fieldNumber !== 2 || spec.wireType !== 2 || !spec.bytes) continue;
          const specFields = readPbFields(spec.bytes);
          if (!specFields) return undefined;
          const eagerSet = new Set<string>();
          for (const item of specFields) {
            if (item.fieldNumber !== 14 || item.wireType !== 2 || !item.bytes) continue;
            const toolFields = readPbFields(item.bytes);
            if (!toolFields) return undefined;
            let toolName: string | undefined;
            let isEager = false;
            for (const tf of toolFields) {
              if (tf.fieldNumber === 1 && tf.wireType === 2 && tf.bytes) {
                toolName = tf.bytes.toString("utf-8");
              } else if (tf.fieldNumber === 2 && tf.wireType === 2 && tf.bytes) {
                const cfgFields = readPbFields(tf.bytes);
                if (!cfgFields) return undefined;
                if (cfgFields.some((cf) => cf.fieldNumber === 2 && cf.varint === 1)) {
                  isEager = true;
                }
              }
            }
            if (toolName && isEager) {
              eagerSet.add(toolName);
            }
          }
          serverEagerSets.push(eagerSet);
        }
      }
    }
  }
  return serverEagerSets;
}

function cachedTrajectoryFieldsMatchEagerBridgeTools(
  fields: Buffer,
  expectedEagerTools: readonly string[],
): boolean {
  const serverEagerSets = extractMcpServerEagerToolsFromTrajectoryFields(fields);
  if (!serverEagerSets) return false;
  if (serverEagerSets.length === 0) return true;
  const expectedSet = new Set(expectedEagerTools);
  return serverEagerSets.every((serverSet) => {
    if (serverSet.size !== expectedSet.size) return false;
    for (const toolName of expectedSet) {
      if (!serverSet.has(toolName)) return false;
    }
    return true;
  });
}

export function buildPiToolsTrajectoryMetadataFields(
  agentName: string,
  mcpDirectory?: string,
  eagerBridgeTools: readonly string[] = getEagerPiBridgeTools(),
): Buffer {
  const effectiveDir = mcpDirectory ?? path.join(piConfigDir("antigravity"), "bridges", "default");
  const bridgeUri = pathToFileURL(effectiveDir).href;
  const agentFilePath = path.join(effectiveDir, ".agents", "agents", agentName, "agent.md");
  const agentUri = pathToFileURL(agentFilePath).href;

  let description = PI_TOOLS_AGENT_DESCRIPTION;
  let promptBody = "You are the agent for the current Pi coding session. Complete the user request using Pi tools.";
  let declaredTools: string[] = [...PI_TOOLS_AGENT_NATIVE_TOOLS];
  let mcpServers: Array<{ name: string; serverUrl: string; headers?: Record<string, string> }> = [];

  if (mcpDirectory && existsSync(agentFilePath)) {
    try {
      const raw = readFileSync(agentFilePath, "utf-8");
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
      if (match) {
        const parsed = record(JSON.parse(match[1]!));
        if (typeof parsed?.description === "string" && parsed.description.trim()) {
          description = parsed.description;
        }
        if (Array.isArray(parsed?.tools)) {
          declaredTools = parsed.tools.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          );
        }
        if (Array.isArray(parsed?.mcpServers)) {
          mcpServers = parsed.mcpServers
            .map((item) => record(item))
            .filter(
              (item): item is Record<string, unknown> =>
                typeof item?.name === "string" &&
                (typeof item?.url === "string" || typeof item?.serverUrl === "string"),
            )
            .map((item) => ({
              name: String(item.name),
              serverUrl: String(item.url ?? item.serverUrl),
              headers: record(item.headers) as Record<string, string> | undefined,
            }));
        }
        if (match[2]?.trim()) {
          promptBody = match[2].trim();
        }
      }
    } catch {
      // Fall back to default agent prompt/description if frontmatter cannot be read
    }
  }

  const sections = [
    pbBytesField(1, Buffer.concat([pbBytesField(1, "System Prompt"), pbBytesField(2, promptBody)])),
    ...[
      "user_information",
      "mcp_servers",
      "user_rules",
      "skills",
      "messaging",
      "artifacts",
      "guidelines",
      "communication_style",
    ].map((section) => pbBytesField(2, section)),
  ].map((inner) => pbBytesField(2, inner));

  const toolFields = declaredTools.map((toolName) =>
    pbBytesField(3, Buffer.concat([pbBytesField(1, toolName), pbVarintField(2, 1)])),
  );

  const checks = [
    "message_continue_check",
    "terminal_step_check",
    "max_generator_invocations_check",
    "empty_output_continuation_check",
    "force_invocation",
    "no_tool_call_check",
  ].map((checkName) => pbBytesField(5, Buffer.concat([pbBytesField(1, checkName), pbVarintField(2, 1)])));

  const mcpServerFields = mcpServers.map((server) => {
    const headerFields = Object.entries(server.headers ?? {}).map(([key, val]) =>
      pbBytesField(9, Buffer.concat([pbBytesField(1, key), pbBytesField(2, String(val))])),
    );
    const toolConfigFields = eagerBridgeTools.map((toolName) =>
      pbBytesField(
        14,
        Buffer.concat([pbBytesField(1, toolName), pbBytesField(2, pbVarintField(2, 1))]),
      ),
    );
    return pbBytesField(
      3,
      Buffer.concat([
        pbVarintField(1, 0),
        pbBytesField(
          2,
          Buffer.concat([
            pbBytesField(1, server.name),
            pbBytesField(6, server.serverUrl),
            ...headerFields,
            ...toolConfigFields,
          ]),
        ),
      ]),
    );
  });

  const f18 = pbBytesField(
    18,
    Buffer.concat([
      pbBytesField(1, Buffer.concat([...sections, ...toolFields, ...checks])),
      pbBytesField(
        4,
        Buffer.concat([
          pbBytesField(1, pbVarintField(2, 0)),
          pbBytesField(2, pbVarintField(1, 0)),
          ...mcpServerFields,
          pbBytesField(4, pbVarintField(1, 0)),
          pbBytesField(7, pbVarintField(1, 0)),
          pbBytesField(8, agentUri),
          pbBytesField(9, pbVarintField(1, 0)),
        ]),
      ),
    ]),
  );

  const field1 = pbBytesField(1, Buffer.concat([pbBytesField(1, bridgeUri), pbBytesField(3, Buffer.alloc(0))]));
  const field4 = pbBytesField(
    4,
    Buffer.concat([
      pbBytesField(1, agentName),
      pbBytesField(8, description),
      pbVarintField(12, 0),
      pbVarintField(13, 1),
      pbBytesField(7, f18),
    ]),
  );
  const field7 = pbBytesField(7, bridgeUri);
  const field10 = pbBytesField(
    10,
    Buffer.concat([pbBytesField(17, pbBytesField(16, agentUri)), f18]),
  );

  return Buffer.concat([field1, field4, field7, field10]);
}

export const DEFAULT_FULL_SWEEP_THROTTLE_MS = 12 * 60 * 60 * 1000;

function antigravityStateDir(homeDirectory: string): string {
  return homeDirectory === os.homedir()
    ? piConfigDir("antigravity")
    : path.join(homeDirectory, ".pi", "agent", "antigravity");
}

function fullSweepMarkerPath(homeDirectory: string): string {
  return path.join(antigravityStateDir(homeDirectory), "last-full-sweep.json");
}

function writeFullSweepMarkerAtomic(markerPath: string, timestampMs: number, pid: number): void {
  try {
    mkdirSync(path.dirname(markerPath), { recursive: true });
    const tmp = `${markerPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lastRunAt: timestampMs, pid }), "utf-8");
    renameSync(tmp, markerPath);
  } catch {
    // Best-effort marker update
  }
}

export interface DetachAgyMetadataOptions {
  skipMetadataJson?: boolean;
  busyTimeoutMs?: number;
}

/**
 * Detach session-owned `pi-tools-*` agent and private bridge workspace URIs from
 * agy's local conversation database and summary caches. Runs synchronously so it
 * is safe in `session_shutdown`, mode/session switches, and `process.on("exit")`.
 */
export function detachAgyConversationBridgeMetadata(
  conversationId: string | undefined,
  homeDirectory = os.homedir(),
  options?: DetachAgyMetadataOptions,
): boolean {
  if (!conversationId || !/^[0-9a-f-]{36}$/i.test(conversationId)) return false;
  const baseDir = path.join(homeDirectory, ".gemini", "antigravity-cli");
  const busyTimeoutMs = Math.max(0, Math.trunc(options?.busyTimeoutMs ?? 2000));
  let modified = false;

  // 1. Strip from conversations/<id>.db (`trajectory_metadata_blob`)
  const convDbPath = path.join(baseDir, "conversations", `${conversationId}.db`);
  if (existsSync(convDbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(convDbPath);
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      const row = db
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data?: Uint8Array } | undefined;
      if (row?.data) {
        const current = Buffer.from(row.data);
        if (current.includes(PI_TOOLS_AGENT_MARKER) || current.includes(BRIDGE_PATH_MARKER)) {
          const { cleaned, stripped } = splitAgyTrajectoryBridgeMetadata(current);
          rememberDetachedBridgeFields(conversationId, stripped);
          if (!cleaned.equals(current)) {
            db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(cleaned);
            modified = true;
          }
        }
      }
    } catch {
      // Best-effort
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  // 2. Strip from conversation_summaries.db
  const summariesDbPath = path.join(baseDir, "conversation_summaries.db");
  if (existsSync(summariesDbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(summariesDbPath);
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      if (stripBridgeMetadataFromSummariesRow(db, conversationId).status === "cleaned") {
        modified = true;
      }
    } catch {
      // Best-effort
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  // 3. Strip from cache/conversation_metadata.json
  if (!options?.skipMetadataJson) {
    if (stripBridgeMetadataFromJsonCache([conversationId], homeDirectory)) {
      modified = true;
    }
  }

  return modified;
}

/**
 * Re-attach the `pi-tools-*` custom agent and bridge workspace fields to
 * `trajectory_metadata_blob` right before spawning a new `agy` process on an
 * existing conversation in `pi-tools` mode. When `agy` resumes `--conversation`,
 * it ignores `--agent` and only reads `trajectory_metadata_blob` (`field 4` / `field 10`).
 */
export function attachAgyConversationBridgeMetadata(
  conversationId: string | undefined,
  agentName: string | undefined,
  mcpDirectory?: string,
  homeDirectory = os.homedir(),
): boolean {
  if (
    !conversationId ||
    !/^[0-9a-f-]{36}$/i.test(conversationId) ||
    !isPiToolsAgentName(agentName)
  ) {
    return false;
  }
  const convDbPath = path.join(
    homeDirectory,
    ".gemini",
    "antigravity-cli",
    "conversations",
    `${conversationId}.db`,
  );
  if (!existsSync(convDbPath)) return false;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(convDbPath);
    db.exec("PRAGMA busy_timeout = 2000;");
    const row = db
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
      .get() as { data?: Uint8Array } | undefined;
    if (!row?.data) return false;
    const current = Buffer.from(row.data);
    const { cleaned, stripped } = splitAgyTrajectoryBridgeMetadata(current);
    rememberDetachedBridgeFields(conversationId, stripped);

    const cached = detachedTrajectoryBridgeFields.get(conversationId);
    const agentMarker = Buffer.from(agentName, "utf-8");
    const bridgeMarker = mcpDirectory
      ? Buffer.from(pathToFileURL(mcpDirectory).href, "utf-8")
      : undefined;
    const expectedEagerTools = getEagerPiBridgeTools();
    const fieldsToAttach =
      cached &&
      cached.includes(agentMarker) &&
      (!bridgeMarker || cached.includes(bridgeMarker)) &&
      cachedTrajectoryFieldsMatchEagerBridgeTools(cached, expectedEagerTools)
        ? cached
        : buildPiToolsTrajectoryMetadataFields(agentName, mcpDirectory, expectedEagerTools);
    rememberDetachedBridgeFields(conversationId, fieldsToAttach);

    const next = Buffer.concat([cleaned, fieldsToAttach]);
    if (!next.equals(current)) {
      db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(next);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Prepare `trajectory_metadata_blob` before spawning `agy` on an existing
 * conversation: attach `pi-tools-*` fields when `agentName` is a `pi-tools-*`
 * agent, or detach them when running with the default agent (`/boost` / `/teamwork`).
 */
export function prepareAgyConversationBridgeMetadata(
  conversationId: string | undefined,
  agentName: string | undefined,
  mcpDirectory?: string,
  homeDirectory = os.homedir(),
): boolean {
  if (!conversationId) return false;
  if (isPiToolsAgentName(agentName)) {
    return attachAgyConversationBridgeMetadata(
      conversationId,
      agentName,
      mcpDirectory,
      homeDirectory,
    );
  }
  return detachAgyConversationBridgeMetadata(conversationId, homeDirectory);
}

export interface BackgroundSweepOptions {
  throttleMs?: number;
  busyTimeoutMs?: number;
  now?: number;
  /** Optional worker URL override (defaults to plain-JS `lib/sweep-worker.mjs`). */
  workerUrl?: URL;
  /** Optional error hook; defaults to logging genuine worker launch/runtime errors. */
  onError?: (error: string) => void;
}

export interface BackgroundSweepResult extends SweepPiToolsDetailedResult {
  error?: string;
}

const inFlightBackgroundSweeps = new Map<string, Promise<BackgroundSweepResult>>();

/**
 * Run `sweepStalePiToolsConversationsDetailed()` off the TUI main thread inside
 * a plain-JS ESM `worker_threads` Worker (`lib/sweep-worker.mjs`, compatible
 * with `node_modules` installs on Node 22/24/26 where TS type-stripping is
 * disallowed).
 *
 * - Returns `undefined` immediately when within the throttle window.
 * - Advances `last-full-sweep.json` ONLY after the sweep completes with
 *   `failed === 0` and no worker error so lock contention / crashes retry.
 * - Calls `worker.unref()` AFTER attaching all listeners so Node never blocks
 *   process exit waiting on the background sweep.
 */
export function scheduleBackgroundPiToolsSweep(
  homeDirectory = os.homedir(),
  currentPid = process.pid,
  options?: BackgroundSweepOptions,
): Promise<BackgroundSweepResult> | undefined {
  const throttleMs = Math.max(
    0,
    Math.trunc(options?.throttleMs ?? DEFAULT_FULL_SWEEP_THROTTLE_MS),
  );
  const busyTimeoutMs = Math.max(
    0,
    Math.trunc(options?.busyTimeoutMs ?? DEFAULT_SWEEP_BUSY_TIMEOUT_MS),
  );
  const now = options?.now ?? Date.now();
  const markerPath = fullSweepMarkerPath(homeDirectory);

  const existing = inFlightBackgroundSweeps.get(homeDirectory);
  if (existing) return existing;

  if (throttleMs > 0 && existsSync(markerPath)) {
    try {
      const parsed = record(JSON.parse(readFileSync(markerPath, "utf-8")));
      const lastRunAt = typeof parsed?.lastRunAt === "number" ? parsed.lastRunAt : 0;
      if (lastRunAt > 0 && now - lastRunAt < throttleMs) {
        return undefined;
      }
    } catch {
      // Malformed marker: proceed with sweep and overwrite marker upon success.
    }
  }

  const workerUrl = options?.workerUrl ?? new URL("./sweep-worker.mjs", import.meta.url);
  const reportError =
    options?.onError ?? ((msg: string) => console.error(`pi-agy: background sweep failed: ${msg}`));

  const promise = new Promise<BackgroundSweepResult>((resolve) => {
    let settled = false;
    const finish = (result: BackgroundSweepResult) => {
      if (settled) return;
      settled = true;
      inFlightBackgroundSweeps.delete(homeDirectory);
      if (!result.error && result.failed === 0) {
        writeFullSweepMarkerAtomic(markerPath, Date.now(), currentPid);
      } else if (result.error) {
        reportError(result.error);
      }
      resolve(result);
    };
    try {
      const worker = new Worker(workerUrl, {
        workerData: {
          homeDirectory,
          currentPid,
          busyTimeoutMs,
        },
      });
      worker.once("message", (msg: Partial<BackgroundSweepResult>) => {
        finish({
          cleaned: typeof msg?.cleaned === "number" ? msg.cleaned : 0,
          skippedLive: typeof msg?.skippedLive === "number" ? msg.skippedLive : 0,
          failed: typeof msg?.failed === "number" ? msg.failed : 0,
          ...(typeof msg?.error === "string" && msg.error ? { error: msg.error } : {}),
        });
      });
      worker.once("error", (err) => {
        finish({
          cleaned: 0,
          skippedLive: 0,
          failed: 1,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      worker.once("exit", (code) => {
        finish({
          cleaned: 0,
          skippedLive: 0,
          failed: code === 0 ? 0 : 1,
          ...(code !== 0 ? { error: `sweep worker exited with code ${code}` } : {}),
        });
      });
      // Register ALL listeners BEFORE unref(): attaching a "message" listener
      // re-refs the worker's MessagePort in Node 22/24/26.
      worker.unref();
    } catch (error) {
      finish({
        cleaned: 0,
        skippedLive: 0,
        failed: 1,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  inFlightBackgroundSweeps.set(homeDirectory, promise);
  return promise;
}

