import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { piConfigDir } from "./config.ts";
import { getEagerPiBridgeToolsConfigAsync } from "./pi-tools-agent.ts";

/** One process's workspace MCP discovery, passed only to its agy children. */
export function createPrivateMcpConfig(root = piConfigDir("antigravity/bridges")) {
  const id = randomUUID();
  // agy caches descriptors by server name; keep that key unique and short.
  const serverName = `pi-${id.replaceAll("-", "").slice(0, 12)}`;
  const directory = path.join(root, id);
  const agentsDirectory = path.join(directory, ".agents");
  let writtenSignature: string | undefined;

  return {
    serverName,
    directory,
    async write(url: string, token: string): Promise<void> {
      const tools = await getEagerPiBridgeToolsConfigAsync();
      const nextSignature = `${url}\0${token}\0${Object.keys(tools).join(",")}`;
      if (writtenSignature === nextSignature) return;
      writtenSignature = undefined;
      await mkdir(agentsDirectory, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(agentsDirectory, "mcp_config.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              [serverName]: {
                url,
                serverUrl: url,
                headers: { "x-pi-bridge-token": token },
                tools,
              },
            },
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      writtenSignature = nextSignature;
    },
    async remove(): Promise<void> {
      writtenSignature = undefined;
      await rm(directory, { recursive: true, force: true });
    },
    removeSync(): void {
      writtenSignature = undefined;
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on process exit.
      }
    },
  };
}
