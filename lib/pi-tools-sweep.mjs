import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const DEFAULT_SWEEP_BUSY_TIMEOUT_MS = 250;

const PI_TOOLS_AGENT_MARKER = Buffer.from("pi-tools-", "utf-8");
const BRIDGE_PATH_MARKER = Buffer.from("/antigravity/bridges/", "utf-8");
const PI_TOOLS_PID_RE = /pi-tools-(\d+)-/g;
const UUID_RE = /^[0-9a-f-]{36}$/i;

function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : undefined;
}

export function isPiToolsAgentName(value) {
  return typeof value === "string" && value.startsWith("pi-tools-");
}

export function isBridgeWorkspaceUri(value) {
  return typeof value === "string" && value.includes("/antigravity/bridges/");
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function bridgeDirStillExists(uri) {
  try {
    const filePath = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
    return existsSync(filePath);
  } catch {
    return false;
  }
}

export function agyConversationMetadataPath(homeDirectory = os.homedir()) {
  return path.join(
    homeDirectory,
    ".gemini",
    "antigravity-cli",
    "cache",
    "conversation_metadata.json",
  );
}

function readVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift < 35) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7;
  }
  return undefined;
}

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

export function splitAgyTrajectoryBridgeMetadata(buf) {
  const source = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const cleanedChunks = [];
  const strippedChunks = [];
  let offset = 0;

  while (offset < source.length) {
    const fieldStart = offset;
    const tagInfo = readVarint(source, offset);
    if (!tagInfo) return { cleaned: source, stripped: Buffer.alloc(0) };
    const tag = tagInfo.value;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    offset = tagInfo.next;

    if (wireType === 0) {
      const val = readVarint(source, offset);
      if (!val) return { cleaned: source, stripped: Buffer.alloc(0) };
      offset = val.next;
      cleanedChunks.push(source.subarray(fieldStart, offset));
    } else if (wireType === 1) {
      if (offset + 8 > source.length) return { cleaned: source, stripped: Buffer.alloc(0) };
      offset += 8;
      cleanedChunks.push(source.subarray(fieldStart, offset));
    } else if (wireType === 5) {
      if (offset + 4 > source.length) return { cleaned: source, stripped: Buffer.alloc(0) };
      offset += 4;
      cleanedChunks.push(source.subarray(fieldStart, offset));
    } else if (wireType === 2) {
      const lenInfo = readVarint(source, offset);
      if (!lenInfo || lenInfo.next + lenInfo.value > source.length) {
        return { cleaned: source, stripped: Buffer.alloc(0) };
      }
      const bodyStart = lenInfo.next;
      const bodyEnd = bodyStart + lenInfo.value;
      offset = bodyEnd;
      const body = source.subarray(bodyStart, bodyEnd);
      if (
        ((fieldNumber === 4 || fieldNumber === 10) && body.includes(PI_TOOLS_AGENT_MARKER)) ||
        ((fieldNumber === 1 || fieldNumber === 7) && body.includes(BRIDGE_PATH_MARKER))
      ) {
        strippedChunks.push(source.subarray(fieldStart, bodyEnd));
        continue;
      }
      cleanedChunks.push(source.subarray(fieldStart, bodyEnd));
    } else {
      return { cleaned: source, stripped: Buffer.alloc(0) };
    }
  }

  return {
    cleaned: Buffer.concat(cleanedChunks),
    stripped: Buffer.concat(strippedChunks),
  };
}

export function stripAgyTrajectoryBridgeMetadata(buf) {
  return splitAgyTrajectoryBridgeMetadata(buf).cleaned;
}

export function stripAgySummaryBridgeMetadata(buf) {
  const source = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const chunks = [];
  let offset = 0;

  while (offset < source.length) {
    const fieldStart = offset;
    const tagInfo = readVarint(source, offset);
    if (!tagInfo) return source;
    const tag = tagInfo.value;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    offset = tagInfo.next;

    if (wireType === 0) {
      const val = readVarint(source, offset);
      if (!val) return source;
      offset = val.next;
      chunks.push(source.subarray(fieldStart, offset));
    } else if (wireType === 1) {
      if (offset + 8 > source.length) return source;
      offset += 8;
      chunks.push(source.subarray(fieldStart, offset));
    } else if (wireType === 5) {
      if (offset + 4 > source.length) return source;
      offset += 4;
      chunks.push(source.subarray(fieldStart, offset));
    } else if (wireType === 2) {
      const lenInfo = readVarint(source, offset);
      if (!lenInfo || lenInfo.next + lenInfo.value > source.length) return source;
      const bodyStart = lenInfo.next;
      const bodyEnd = bodyStart + lenInfo.value;
      offset = bodyEnd;
      const body = source.subarray(bodyStart, bodyEnd);
      if (fieldNumber === 9 && body.includes(BRIDGE_PATH_MARKER)) {
        continue;
      }
      if (fieldNumber === 17) {
        const cleanedInner = stripAgyTrajectoryBridgeMetadata(body);
        chunks.push(
          encodeVarint((17 << 3) | 2),
          encodeVarint(cleanedInner.length),
          cleanedInner,
        );
        continue;
      }
      if (body.includes(PI_TOOLS_AGENT_MARKER)) {
        continue;
      }
      chunks.push(source.subarray(fieldStart, bodyEnd));
    } else {
      return source;
    }
  }

  return Buffer.concat(chunks);
}

/**
 * Return true if any `pi-tools-<pid>-` agent reference in `input` belongs to
 * `currentPid` or a currently live PID (so sweeps never clobber a conversation
 * that was freshly re-attached by a live Pi process).
 */
export function hasLivePiToolsOwner(input, currentPid = process.pid) {
  if (!input) return false;
  const text = Buffer.isBuffer(input)
    ? input.includes(PI_TOOLS_AGENT_MARKER)
      ? input.toString("latin1")
      : ""
    : typeof input === "string"
      ? input
      : "";
  if (!text) return false;
  PI_TOOLS_PID_RE.lastIndex = 0;
  let match;
  while ((match = PI_TOOLS_PID_RE.exec(text)) !== null) {
    const ownerPid = Number(match[1]);
    if (ownerPid === currentPid || isPidAlive(ownerPid)) {
      return true;
    }
  }
  return false;
}

export function stripBridgeMetadataFromSummariesRow(db, conversationId, options) {
  const row = db
    .prepare(
      "SELECT agent_name, workspace_uris, raw_summary FROM conversation_summaries WHERE conversation_id = ?",
    )
    .get(conversationId);
  if (!row) return { status: "clean" };

  const currentRaw = row.raw_summary ? Buffer.from(row.raw_summary) : undefined;
  if (options?.revalidateLiveOwner) {
    const currentPid = options.currentPid ?? process.pid;
    if (
      hasLivePiToolsOwner(row.agent_name, currentPid) ||
      (currentRaw && hasLivePiToolsOwner(currentRaw, currentPid))
    ) {
      return { status: "skipped-live" };
    }
  }

  const nextAgentName = isPiToolsAgentName(row.agent_name) ? "" : (row.agent_name ?? "");
  let nextWorkspaceUris = row.workspace_uris ?? "[]";
  try {
    const parsedUris = JSON.parse(nextWorkspaceUris);
    if (Array.isArray(parsedUris)) {
      const filtered = parsedUris.filter((u) => {
        if (typeof u !== "string" || !isBridgeWorkspaceUri(u)) return true;
        if (options?.revalidateLiveOwner && bridgeDirStillExists(u)) return true;
        return false;
      });
      if (filtered.length !== parsedUris.length) {
        nextWorkspaceUris = JSON.stringify(filtered);
      }
    }
  } catch {
    // Leave malformed JSON untouched
  }

  const nextRaw =
    currentRaw &&
    (currentRaw.includes(PI_TOOLS_AGENT_MARKER) || currentRaw.includes(BRIDGE_PATH_MARKER))
      ? stripAgySummaryBridgeMetadata(currentRaw)
      : currentRaw;

  if (
    nextAgentName !== (row.agent_name ?? "") ||
    nextWorkspaceUris !== (row.workspace_uris ?? "[]") ||
    (currentRaw && nextRaw && !nextRaw.equals(currentRaw))
  ) {
    db.prepare(
      "UPDATE conversation_summaries SET agent_name = ?, workspace_uris = ?, raw_summary = ? WHERE conversation_id = ?",
    ).run(nextAgentName, nextWorkspaceUris, nextRaw ?? null, conversationId);
    return { status: "cleaned" };
  }
  return { status: "clean" };
}

export function stripBridgeMetadataFromJsonCache(conversationIds, homeDirectory, options) {
  const metadataPath = agyConversationMetadataPath(homeDirectory);
  if (!existsSync(metadataPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(metadataPath, "utf-8"));
    const conversations = record(parsed?.conversations);
    if (!conversations) return false;
    let jsonChanged = false;
    for (const conversationId of conversationIds) {
      const entry = record(conversations[conversationId]);
      const summary = record(entry?.summary) ?? entry;
      if (!summary) continue;
      if (
        options?.revalidateLiveOwner &&
        hasLivePiToolsOwner(summary.AgentName, options.currentPid ?? process.pid)
      ) {
        continue;
      }
      if (isPiToolsAgentName(summary.AgentName)) {
        summary.AgentName = "";
        jsonChanged = true;
      }
      if (Array.isArray(summary.WorkspaceURIs)) {
        const filtered = summary.WorkspaceURIs.filter((u) => {
          if (typeof u !== "string" || !isBridgeWorkspaceUri(u)) return true;
          if (options?.revalidateLiveOwner && bridgeDirStillExists(u)) return true;
          return false;
        });
        if (filtered.length !== summary.WorkspaceURIs.length) {
          summary.WorkspaceURIs = filtered;
          jsonChanged = true;
        }
      }
    }
    if (jsonChanged) {
      writeFileSync(metadataPath, JSON.stringify(parsed), "utf-8");
      return true;
    }
  } catch {
    // Best-effort
  }
  return false;
}

function stripTrajectoryDbIfStale(convDbPath, currentPid, busyTimeoutMs) {
  if (!existsSync(convDbPath)) return { status: "clean" };
  let db;
  let inTx = false;
  try {
    db = new DatabaseSync(convDbPath);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    db.exec("BEGIN IMMEDIATE;");
    inTx = true;
    const row = db
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
      .get();
    if (!row?.data) {
      db.exec("ROLLBACK;");
      inTx = false;
      return { status: "clean" };
    }
    const current = Buffer.from(row.data);
    if (!current.includes(PI_TOOLS_AGENT_MARKER) && !current.includes(BRIDGE_PATH_MARKER)) {
      db.exec("ROLLBACK;");
      inTx = false;
      return { status: "clean" };
    }
    // Revalidate live owner inside BEGIN IMMEDIATE so a concurrent re-attach is never stripped.
    if (hasLivePiToolsOwner(current, currentPid)) {
      db.exec("ROLLBACK;");
      inTx = false;
      return { status: "skipped-live" };
    }
    const { cleaned } = splitAgyTrajectoryBridgeMetadata(current);
    if (cleaned.equals(current)) {
      db.exec("ROLLBACK;");
      inTx = false;
      return { status: "clean" };
    }
    db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(cleaned);
    db.exec("COMMIT;");
    inTx = false;
    return { status: "cleaned" };
  } catch {
    if (inTx && db) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Best-effort rollback
      }
    }
    return { status: "failed" };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}

function cleanStaleLastConversationsJson(homeDirectory) {
  const lastConversationsPath = path.join(
    homeDirectory,
    ".gemini",
    "antigravity-cli",
    "cache",
    "last_conversations.json",
  );
  if (!existsSync(lastConversationsPath)) return;
  try {
    const parsed = record(JSON.parse(readFileSync(lastConversationsPath, "utf-8")));
    if (!parsed) return;
    let changed = false;
    for (const workspaceKey of Object.keys(parsed)) {
      if (isBridgeWorkspaceUri(workspaceKey) && !bridgeDirStillExists(workspaceKey)) {
        delete parsed[workspaceKey];
        changed = true;
      }
    }
    if (changed) {
      writeFileSync(lastConversationsPath, JSON.stringify(parsed, null, 2), "utf-8");
    }
  } catch {
    // Best-effort
  }
}

/**
 * Clean up conversations left bound to a dead `pi-tools-<pid>-*` process or a
 * removed `/antigravity/bridges/<instance>` directory.
 *
 * Safety invariants:
 * 1. Revalidates live PID ownership inside each `BEGIN IMMEDIATE` transaction
 *    (both trajectory DB and summaries DB) so a conversation freshly
 *    re-attached by another live Pi process is never stripped.
 * 2. If a trajectory DB is locked/fails, its summary row is NOT stripped so
 *    subsequent sweeps still discover and retry it.
 * 3. Summary cleanup is only counted after `COMMIT;` succeeds (rollback or
 *    lock contention reports `failed > 0` instead of false success).
 */
export function sweepStalePiToolsConversationsDetailed(
  homeDirectory = os.homedir(),
  currentPid = process.pid,
  options,
) {
  const busyTimeoutMs = Math.max(
    0,
    Math.trunc(options?.busyTimeoutMs ?? DEFAULT_SWEEP_BUSY_TIMEOUT_MS),
  );
  const baseDir = path.join(homeDirectory, ".gemini", "antigravity-cli");
  const summariesDbPath = path.join(baseDir, "conversation_summaries.db");
  const candidates = new Set();
  let failed = 0;
  let skippedLive = 0;

  if (existsSync(summariesDbPath)) {
    let db;
    try {
      db = new DatabaseSync(summariesDbPath, { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      const rows = db
        .prepare(
          "SELECT conversation_id, agent_name, workspace_uris FROM conversation_summaries WHERE agent_name LIKE 'pi-tools-%' OR workspace_uris LIKE '%/antigravity/bridges/%'",
        )
        .all();
      for (const row of rows) {
        const cid = row?.conversation_id;
        if (typeof cid !== "string" || !UUID_RE.test(cid)) continue;
        if (hasLivePiToolsOwner(row.agent_name, currentPid)) {
          skippedLive += 1;
          continue;
        }
        if (isPiToolsAgentName(row.agent_name)) {
          candidates.add(cid);
          continue;
        }
        if (typeof row.workspace_uris === "string" && row.workspace_uris.includes("/antigravity/bridges/")) {
          try {
            const uris = JSON.parse(row.workspace_uris);
            if (
              Array.isArray(uris) &&
              uris.some(
                (u) =>
                  typeof u === "string" &&
                  isBridgeWorkspaceUri(u) &&
                  !bridgeDirStillExists(u),
              )
            ) {
              candidates.add(cid);
            }
          } catch {
            // Ignore malformed JSON
          }
        }
      }
    } catch {
      failed += 1;
      return { cleaned: 0, skippedLive, failed };
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  const trajectoryCleaned = new Set();
  const summaryEligible = new Set();
  for (const cid of candidates) {
    const convDbPath = path.join(baseDir, "conversations", `${cid}.db`);
    const res = stripTrajectoryDbIfStale(convDbPath, currentPid, busyTimeoutMs);
    if (res.status === "skipped-live") {
      skippedLive += 1;
      continue;
    }
    if (res.status === "failed") {
      // Leave summary row intact so the next sweep discovers and retries this cid.
      failed += 1;
      continue;
    }
    if (res.status === "cleaned") {
      trajectoryCleaned.add(cid);
    }
    summaryEligible.add(cid);
  }

  const committedCleaned = new Set();
  const liveDuringSummaryTx = new Set();
  let summaryTxSucceeded = true;

  if (summaryEligible.size > 0 && existsSync(summariesDbPath)) {
    let db;
    let inTx = false;
    const pendingSummaryCleaned = new Set();
    try {
      db = new DatabaseSync(summariesDbPath);
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      db.exec("BEGIN IMMEDIATE;");
      inTx = true;
      for (const cid of summaryEligible) {
        const res = stripBridgeMetadataFromSummariesRow(db, cid, {
          revalidateLiveOwner: true,
          currentPid,
        });
        if (res.status === "skipped-live") {
          liveDuringSummaryTx.add(cid);
          skippedLive += 1;
        } else if (res.status === "cleaned") {
          pendingSummaryCleaned.add(cid);
        }
      }
      db.exec("COMMIT;");
      inTx = false;
      for (const cid of trajectoryCleaned) {
        if (!liveDuringSummaryTx.has(cid)) committedCleaned.add(cid);
      }
      for (const cid of pendingSummaryCleaned) {
        committedCleaned.add(cid);
      }
    } catch {
      summaryTxSucceeded = false;
      failed += summaryEligible.size;
      if (inTx && db) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // Best-effort rollback
        }
      }
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  } else {
    for (const cid of trajectoryCleaned) {
      committedCleaned.add(cid);
    }
  }

  if (summaryTxSucceeded && summaryEligible.size > 0) {
    const jsonTargets = [...summaryEligible].filter((cid) => !liveDuringSummaryTx.has(cid));
    if (
      jsonTargets.length > 0 &&
      stripBridgeMetadataFromJsonCache(jsonTargets, homeDirectory, {
        revalidateLiveOwner: true,
        currentPid,
      }) &&
      committedCleaned.size === 0
    ) {
      for (const cid of jsonTargets) committedCleaned.add(cid);
    }
  }

  cleanStaleLastConversationsJson(homeDirectory);
  return { cleaned: committedCleaned.size, skippedLive, failed };
}

export function sweepStalePiToolsConversations(
  homeDirectory = os.homedir(),
  currentPid = process.pid,
  options,
) {
  return sweepStalePiToolsConversationsDetailed(homeDirectory, currentPid, options).cleaned;
}
