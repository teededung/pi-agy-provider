import type { DatabaseSync } from "node:sqlite";

export const DEFAULT_SWEEP_BUSY_TIMEOUT_MS: number;

export interface SweepPiToolsOptions {
  busyTimeoutMs?: number;
}

export interface SweepPiToolsDetailedResult {
  cleaned: number;
  skippedLive: number;
  failed: number;
}

export function isPiToolsAgentName(value: unknown): value is string;
export function isBridgeWorkspaceUri(value: unknown): value is string;
export function isPidAlive(pid: number): boolean;
export function bridgeDirStillExists(uri: string): boolean;
export function agyConversationMetadataPath(homeDirectory?: string): string;
export function splitAgyTrajectoryBridgeMetadata(buf: Uint8Array): {
  cleaned: Buffer;
  stripped: Buffer;
};
export function stripAgyTrajectoryBridgeMetadata(buf: Uint8Array): Buffer;
export function stripAgySummaryBridgeMetadata(buf: Uint8Array): Buffer;
export function hasLivePiToolsOwner(input: string | Buffer | undefined, currentPid?: number): boolean;
export function stripBridgeMetadataFromSummariesRow(
  db: DatabaseSync,
  conversationId: string,
  options?: { revalidateLiveOwner?: boolean; currentPid?: number },
): { status: "cleaned" | "clean" | "skipped-live" };
export function stripBridgeMetadataFromJsonCache(
  conversationIds: Iterable<string>,
  homeDirectory: string,
  options?: { revalidateLiveOwner?: boolean; currentPid?: number },
): boolean;
export function sweepStalePiToolsConversationsDetailed(
  homeDirectory?: string,
  currentPid?: number,
  options?: SweepPiToolsOptions,
): SweepPiToolsDetailedResult;
export function sweepStalePiToolsConversations(
  homeDirectory?: string,
  currentPid?: number,
  options?: SweepPiToolsOptions,
): number;
