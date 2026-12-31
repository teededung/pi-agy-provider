import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  attachAgyConversationBridgeMetadata,
  buildPiToolsTrajectoryMetadataFields,
  detachAgyConversationBridgeMetadata,
} from "../lib/conversation-metadata.ts";
import { createPrivateMcpConfig } from "../lib/mcp-config.ts";
import { createPiToolsAgent, getEagerPiBridgeToolsConfig } from "../lib/pi-tools-agent.ts";

// The actual private workspace format is consumed by both native and Pi agy agents.
test("private MCP configurations isolate credentials and clean up only their own directory", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-private-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = createPrivateMcpConfig(root);
  const b = createPrivateMcpConfig(root);
  assert.notEqual(a.directory, b.directory);
  assert.notEqual(a.serverName, b.serverName);
  assert.ok(a.serverName.length <= 16);
  assert.deepEqual(await readdir(root), [], "constructing an extension starts no resources");
  await writeFile(path.join(root, "foreign.json"), "keep");
  await a.write("http://127.0.0.1:1234/mcp", "token-a");
  await b.write("http://127.0.0.1:5678/mcp", "token-b");
  const configFile = (directory: string) => path.join(directory, ".agents", "mcp_config.json");
  assert.deepEqual(JSON.parse(await readFile(configFile(a.directory), "utf8")), {
    mcpServers: {
      [a.serverName]: {
        url: "http://127.0.0.1:1234/mcp",
        serverUrl: "http://127.0.0.1:1234/mcp",
        headers: { "x-pi-bridge-token": "token-a" },
        tools: getEagerPiBridgeToolsConfig(),
      },
    },
  });
  assert.equal((await readFile(configFile(b.directory), "utf8")).includes("token-a"), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(a.directory)).mode & 0o777, 0o700);
    assert.equal((await stat(path.dirname(configFile(a.directory)))).mode & 0o777, 0o700);
    assert.equal((await stat(configFile(a.directory))).mode & 0o777, 0o600);
  }
  await a.remove();
  await a.remove();
  assert.equal(await readFile(path.join(root, "foreign.json"), "utf8"), "keep");
  assert.equal((await readFile(configFile(b.directory), "utf8")).includes("token-b"), true);
  await a.write("http://127.0.0.1:9012/mcp", "new-token");
  assert.equal((await readFile(configFile(a.directory), "utf8")).includes("new-token"), true);
  a.removeSync();
  await b.remove();
  assert.deepEqual(await readdir(root), ["foreign.json"]);
});

test("failed private configuration writes can remove a partially created directory", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-private-mcp-fail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = createPrivateMcpConfig(root);
  await mkdir(config.directory, { recursive: true });
  await writeFile(path.join(config.directory, ".agents"), "not a directory");
  await assert.rejects(config.write("http://127.0.0.1:1234/mcp", "token"));
  await config.remove();
  assert.deepEqual(await readdir(root), []);
});

test("private MCP config and trajectory metadata include configured extra eager bridge tools", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-private-mcp-eager-"));
  const piAgentDir = await mkdtemp(path.join(tmpdir(), "agy-private-mcp-pidir-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  t.after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevEnv === undefined) delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
    else process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = prevEnv;
    await rm(root, { recursive: true, force: true });
    await rm(piAgentDir, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  await writeFile(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_reduce"] } }),
  );
  process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = "pi__env_extra";

  const config = createPrivateMcpConfig(root);
  await config.write("http://127.0.0.1:1234/mcp", "tok-extra");
  const written = JSON.parse(
    await readFile(path.join(config.directory, ".agents", "mcp_config.json"), "utf8"),
  );
  assert.deepEqual(written.mcpServers[config.serverName].tools.pi__ctx_reduce, { eager: true });
  assert.deepEqual(written.mcpServers[config.serverName].tools.pi__env_extra, { eager: true });

  const agentRoot = path.join(config.directory, ".agents", "agents");
  const agent = createPiToolsAgent(agentRoot);
  await agent.prepare({
    serverName: config.serverName,
    url: "http://127.0.0.1:1234/mcp",
    token: "tok-extra",
  });
  const metadata = buildPiToolsTrajectoryMetadataFields(agent.name, config.directory);
  assert.equal(metadata.includes("pi__ctx_reduce"), true);
  assert.equal(metadata.includes("pi__env_extra"), true);
});

test("attachAgyConversationBridgeMetadata invalidates cached detached fields when eager bridge tools change", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "agy-attach-eager-home-"));
  const root = await mkdtemp(path.join(tmpdir(), "agy-attach-eager-mcp-"));
  const piAgentDir = await mkdtemp(path.join(tmpdir(), "agy-attach-eager-pidir-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  t.after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevEnv === undefined) delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
    else process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = prevEnv;
    await rm(home, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(piAgentDir, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  const settingsFile = path.join(piAgentDir, "settings.json");
  await writeFile(
    settingsFile,
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_reduce"] } }),
  );
  process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = "env_one";

  const config = createPrivateMcpConfig(path.join(root, "antigravity", "bridges"));
  const agentRoot = path.join(config.directory, ".agents", "agents");
  const agent = createPiToolsAgent(agentRoot);
  await agent.prepare({
    serverName: config.serverName,
    url: "http://127.0.0.1:1234/mcp",
    token: "tok-attach-eager",
  });

  const cid = "c701fe33-2c2f-4f36-98d4-9a92d54f714c";
  const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(convDir, { recursive: true });
  const convDbPath = path.join(convDir, `${cid}.db`);
  const seedBlob = Buffer.concat([
    Buffer.from([(6 << 3) | 2, cid.length]),
    Buffer.from(cid, "utf-8"),
  ]);
  const initDb = new DatabaseSync(convDbPath);
  initDb.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  initDb.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(seedBlob);
  initDb.close();

  const readBlob = (): Buffer => {
    const db = new DatabaseSync(convDbPath, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data: Uint8Array };
      return Buffer.from(row.data);
    } finally {
      db.close();
    }
  };

  assert.equal(attachAgyConversationBridgeMetadata(cid, agent.name, config.directory, home), true);
  const initialBlob = readBlob();
  assert.equal(initialBlob.includes("pi__ctx_reduce"), true);
  assert.equal(initialBlob.includes("pi__env_one"), true);

  // Detach populates the in-memory detachedTrajectoryBridgeFields cache.
  assert.equal(detachAgyConversationBridgeMetadata(cid, home), true);

  // Change both settings.json and env eager tools; re-attach must rebuild instead of reusing stale cache.
  await writeFile(
    settingsFile,
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_search"] } }),
  );
  process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = "env_two";

  assert.equal(attachAgyConversationBridgeMetadata(cid, agent.name, config.directory, home), true);
  const updatedBlob = readBlob();
  assert.equal(updatedBlob.includes("pi__ctx_search"), true);
  assert.equal(updatedBlob.includes("pi__env_two"), true);
  assert.equal(updatedBlob.includes("pi__ctx_reduce"), false);
  assert.equal(updatedBlob.includes("pi__env_one"), false);

  // Even without an intermediate detach, changing eager tools invalidates the persisted trajectory fields.
  delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  assert.equal(attachAgyConversationBridgeMetadata(cid, agent.name, config.directory, home), true);
  const afterEnvDropBlob = readBlob();
  assert.equal(afterEnvDropBlob.includes("pi__ctx_search"), true);
  assert.equal(afterEnvDropBlob.includes("pi__env_two"), false);

  // Unchanged config reuses cached fields without rewriting SQLite.
  assert.equal(attachAgyConversationBridgeMetadata(cid, agent.name, config.directory, home), false);
});
