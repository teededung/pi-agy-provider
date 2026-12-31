import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import semver from "semver";
import { disposeBtwModelRuntime } from "../extensions/btw.ts";
import { RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import { listAgyArtifacts } from "../lib/artifacts.ts";
import { AgyPiBridge, sanitizeBridgeInputSchema } from "../lib/bridge.ts";
import {
  extractReferencedPromptImages,
  extractReferencedPromptMedia,
} from "../src/provider.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const FAKE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");

function makeFtypBox(majorBrand: string, compatibleBrands: string[] = []): Buffer {
  const size = 16 + compatibleBrands.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write("ftyp", 4, 4, "ascii");
  buf.write(majorBrand, 8, 4, "ascii");
  buf.writeUInt32BE(0, 12);
  compatibleBrands.forEach((brand, idx) => {
    buf.write(brand, 16 + idx * 4, 4, "ascii");
  });
  return buf;
}

test("agy 1.6.5: RECOMMENDED_AGY_VERSION is 1.6.6", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.6.6");
});

test("agy 1.6.4: sanitizeBridgeInputSchema prunes invalid required/null properties while preserving composed and open schemas", async (t) => {
  const raw = {
    type: "object",
    properties: {
      path: { type: "string" },
      broken: null,
      nested: {
        type: "object",
        properties: {
          ok: { type: "number" },
        },
        required: ["ok", "ghost"],
      },
      itemsList: {
        type: "array",
        items: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id", "missing"],
        },
      },
    },
    required: ["path", "broken", "undeclared"],
  };

  const sanitized = sanitizeBridgeInputSchema(raw) as Record<string, unknown>;
  assert.deepEqual(sanitized.required, ["path"]);
  const props = sanitized.properties as Record<string, unknown>;
  assert.equal("broken" in props, false);
  assert.deepEqual((props.nested as Record<string, unknown>).required, ["ok"]);
  assert.deepEqual(
    ((props.itemsList as Record<string, unknown>).items as Record<string, unknown>).required,
    ["id"],
  );
  // Original schema object must not be mutated.
  assert.deepEqual(raw.required, ["path", "broken", "undeclared"]);
  assert.equal("broken" in raw.properties, true);

  // Uncomposed object without properties drops invalid required list.
  const noProps = sanitizeBridgeInputSchema({
    type: "object",
    required: ["orphan"],
  }) as Record<string, unknown>;
  assert.equal("required" in noProps, false);

  // Composed schemas and additionalProperties: true are kept untouched (matching agy 1.6.4).
  const composed = {
    allOf: [{ type: "object", properties: { a: { type: "string" } } }],
    required: ["a"],
  };
  assert.deepEqual(sanitizeBridgeInputSchema(composed), composed);

  const openObj = {
    type: "object",
    additionalProperties: true,
    required: ["dynamicKey"],
  };
  assert.deepEqual(sanitizeBridgeInputSchema(openObj), openObj);

  // End-to-end verification via AgyPiBridge HTTP tools/list.
  const bridge = new AgyPiBridge("pi-bridge-164-test");
  bridge.setToolSource(() => [
    {
      name: "ext_tool",
      description: "third-party extension tool",
      parameters: raw,
    },
  ]);
  bridge.refreshTools();
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });

  const res = await fetch(bridge.url!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const body = (await res.json()) as {
    result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
  };
  const entry = body.result.tools.find((item) => item.name === "pi__ext_tool");
  assert.ok(entry);
  assert.deepEqual(entry.inputSchema.required, ["path"]);
  assert.equal("broken" in (entry.inputSchema.properties as Record<string, unknown>), false);
});

test("agy 1.6.5: extractReferencedPromptImages and listAgyArtifacts support HEIC and HEIF images", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agy-165-heic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const heicDirect = path.join(dir, "photo.heic");
  const heicCompat = path.join(dir, "iphone.heic");
  const heifFile = path.join(dir, "frame.heif");
  const badHeic = path.join(dir, "fake.heic");
  const codeHeic = path.join(dir, "ignored.heic");

  writeFileSync(heicDirect, makeFtypBox("heic", ["mif1"]));
  writeFileSync(heicCompat, makeFtypBox("mif1", ["heic", "heix"]));
  writeFileSync(heifFile, makeFtypBox("mif1", ["msf1"]));
  writeFileSync(badHeic, Buffer.from("not-a-real-heic"));
  writeFileSync(codeHeic, makeFtypBox("heic"));

  const prompt = `Inspect ${heicDirect}, ${heicCompat}, ${heifFile}, ${badHeic}, and \`${codeHeic}\``;
  const images = extractReferencedPromptImages(prompt, dir);
  assert.deepEqual(
    images.map((img) => img.mimeType),
    ["image/heic", "image/heic", "image/heif"],
  );

  // Artifact scanner classifies .heic and .heif as images.
  const convId = "12345678-1234-4234-8234-1234567890ab";
  const convDir = path.join(dir, "brain", convId);
  mkdirSync(convDir, { recursive: true });
  writeFileSync(path.join(convDir, "capture.heic"), makeFtypBox("heic"));
  writeFileSync(path.join(convDir, "still.heif"), makeFtypBox("mif1"));
  const artifacts = await listAgyArtifacts(convId, { brainDir: path.join(dir, "brain") });
  assert.equal(artifacts.length, 2);
  assert.ok(artifacts.every((a) => a.mediaType === "image"));
});

test("pi 1.11.0: prompt image/media path scanners preserve literal leading @ paths before falling back", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agy-165-atpath-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, "@assets"), { recursive: true });
  mkdirSync(path.join(dir, "@docs"), { recursive: true });
  writeFileSync(path.join(dir, "@assets", "literal.png"), TINY_PNG);
  writeFileSync(path.join(dir, "@docs", "spec.pdf"), FAKE_PDF);
  // Legacy @mention fallback when literal @legacy.png does not exist.
  writeFileSync(path.join(dir, "legacy.png"), TINY_PNG);

  const images = extractReferencedPromptImages("Check @assets/literal.png and @legacy.png", dir);
  assert.equal(images.length, 1, "Deduplicated by content hash when same PNG bytes");

  // Use distinct bytes for legacy.png so both attachments are returned and verified separately.
  const otherPng = Buffer.concat([TINY_PNG, Buffer.from([0x00])]);
  writeFileSync(path.join(dir, "legacy.png"), otherPng);
  const bothImages = extractReferencedPromptImages(
    "Check @assets/literal.png and @legacy.png",
    dir,
  );
  assert.equal(bothImages.length, 2);
  assert.equal(bothImages[0]?.data, TINY_PNG.toString("base64"));
  assert.equal(bothImages[1]?.data, otherPng.toString("base64"));

  const media = extractReferencedPromptMedia("Read @docs/spec.pdf", dir);
  assert.equal(media.length, 1);
  assert.equal(media[0]?.mimeType, "application/pdf");
  assert.ok(media[0]?.uri.includes("%40docs/spec.pdf") || media[0]?.uri.includes("@docs/spec.pdf"));
});

test("pi 1.11.0: disposeBtwModelRuntime awaits ModelRuntime.dispose() and tolerates legacy runtimes", async () => {
  let disposed = false;
  await disposeBtwModelRuntime({
    async dispose() {
      disposed = true;
    },
  });
  assert.equal(disposed, true);

  // Older Pi (< 1.11.0) without dispose() must be a safe no-op.
  await disposeBtwModelRuntime({});
  await disposeBtwModelRuntime(undefined);

  // Errors from dispose() must not crash cleanup.
  await disposeBtwModelRuntime({
    async dispose() {
      throw new Error("boom");
    },
  });
});

test("pi 1.12.0: package.json requires semver >= 7.8.6 (GHSA-rfgr-cjwv-66j6)", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { dependencies?: Record<string, string> };
  const range = pkg.dependencies?.semver;
  assert.ok(range, "semver dependency must be declared");
  const min = semver.minVersion(range);
  assert.ok(min && semver.gte(min, "7.8.6"), `expected semver >= 7.8.6, got ${range}`);
});
