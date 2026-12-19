import { parentPort, workerData } from "node:worker_threads";
import { sweepStalePiToolsConversationsDetailed } from "./pi-tools-sweep.mjs";

try {
  const result = sweepStalePiToolsConversationsDetailed(
    workerData.homeDirectory,
    workerData.currentPid,
    { busyTimeoutMs: workerData.busyTimeoutMs },
  );
  parentPort?.postMessage(result);
} catch (error) {
  parentPort?.postMessage({
    cleaned: 0,
    skippedLive: 0,
    failed: 1,
    error: error instanceof Error ? error.message : String(error),
  });
}
