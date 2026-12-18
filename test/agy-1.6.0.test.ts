import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import { AgyPiBridge, selectBridgedTools } from "../lib/bridge.ts";
import { classifyAgyErrorMessage, normalizeImageMimeType } from "../src/provider.ts";

test("agy 1.6.0: RECOMMENDED_AGY_VERSION is 1.6.0", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.6.0");
});

test("agy 1.6.0: AgyPiBridge emits readOnlyHint annotations for read-only Pi tools and sorts tools/list deterministically", async (t) => {
  const bridge = new AgyPiBridge("pi-test160");
  bridge.requireToken("tok-160");

  // Intentionally unsorted order + mix of read-only, mutating, and explicitly annotated tools.
  const selected = selectBridgedTools(
    [
      { name: "write", description: "Write file", parameters: { type: "object", properties: {} } },
      { name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "Run shell", parameters: { type: "object", properties: {} } },
      { name: "grep", description: "Search text", parameters: { type: "object", properties: {} } },
      { name: "find", description: "Find files", parameters: { type: "object", properties: {} } },
      { name: "ls", description: "List dir", parameters: { type: "object", properties: {} } },
      { name: "codemode", description: "Batch JS", parameters: { type: "object", properties: {} } },
      {
        name: "custom_readonly_mcp",
        description: "Custom RO MCP tool",
        parameters: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      } as any,
      {
        name: "custom_unknown_mcp",
        description: "Custom unknown MCP tool",
        parameters: { type: "object", properties: {} },
      },
    ],
    [
      "write",
      "read",
      "bash",
      "grep",
      "find",
      "ls",
      "codemode",
      "custom_readonly_mcp",
      "custom_unknown_mcp",
    ],
    "pi",
  );
  bridge.setToolSource(() => selected);
  bridge.setDynamicTools([
    {
      name: "activate_skill",
      description: "Activate skill",
      parameters: { type: "object", properties: {} },
      handler: async () => ({ content: "ok", isError: false }),
    },
  ]);
  bridge.refreshTools();
  await bridge.start();
  t.after(() => bridge.close());

  const resp = await fetch(bridge.url!, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pi-bridge-token": "tok-160",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(resp.status, 200);
  const payload = (await resp.json()) as {
    result: {
      tools: Array<{
        name: string;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      }>;
    };
  };

  // 1. Deterministic alphabetical sort by tool name (prompt-cache stability).
  const names = payload.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));

  // 2. Read-only built-ins + activate_skill + forwarded custom readOnlyHint advertise readOnlyHint: true.
  const byName = new Map(payload.result.tools.map((tool) => [tool.name, tool]));
  for (const roName of [
    "pi__read",
    "pi__grep",
    "pi__find",
    "pi__ls",
    "pi__activate_skill",
    "pi__custom_readonly_mcp",
  ]) {
    assert.deepEqual(byName.get(roName)?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
    });
  }

  // 3. Mutating and unknown tools MUST NOT advertise readOnlyHint: true.
  for (const rwName of ["pi__bash", "pi__write", "pi__codemode", "pi__custom_unknown_mcp"]) {
    assert.notEqual(byName.get(rwName)?.annotations?.readOnlyHint, true);
  }
});

test("agy 1.5.32-1.6.0: classifyAgyErrorMessage fails fast on third-party quota reached and normalizeImageMimeType maps image/jpg to image/jpeg", () => {
  const errMsg = classifyAgyErrorMessage(
    "API error: third-party quota reached for model claude-opus-5-5",
    { ultraFallbackModel: "google-ai-ultra/gemini-4-neon" },
  );
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: errMsg }), false);
  assert.match(errMsg, /^Quota exceeded:/);
  assert.match(errMsg, /\/agy-usage/);
  assert.match(errMsg, /google-ai-ultra\/gemini-4-neon/);

  assert.equal(normalizeImageMimeType("image/jpg"), "image/jpeg");
  assert.equal(normalizeImageMimeType(" IMAGE/JPG "), "image/jpeg");
  assert.equal(normalizeImageMimeType("image/png"), "image/png");
  assert.equal(normalizeImageMimeType("image/webp"), "image/webp");
  assert.equal(normalizeImageMimeType(undefined), undefined);
});
