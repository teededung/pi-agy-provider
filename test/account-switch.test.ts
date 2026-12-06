import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgyAccountTracker, readAgyAccountFingerprint } from "../lib/account-switch.ts";

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

test("AgyAccountTracker ignores same-account access_token refresh and detects real account switch", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-agy-acct-"));
  const tokenFile = path.join(dir, "oauth.json");
  try {
    // Account A initial
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: { access_token: "acc-1", refresh_token: "ref-a" },
        id_token: fakeJwt({ sub: "111", email: "a@example.com" }),
      }),
    );
    const tracker = new AgyAccountTracker(tokenFile, null);
    assert.equal(await tracker.syncBaseline(), "sub:111");

    // Same account refreshes access_token (file mtime changes, sub stays identical)
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: { access_token: "acc-2-refreshed", refresh_token: "ref-a" },
        id_token: fakeJwt({ sub: "111", email: "a@example.com" }),
      }),
    );
    assert.equal(await tracker.detectSwitch(), undefined);

    // Partial / corrupt write mid-switch is fail-safe (returns undefined)
    await writeFile(tokenFile, '{"token": {');
    assert.equal(await tracker.detectSwitch(), undefined);

    // Cockpit Tools finishes switching to Account B
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: { access_token: "acc-b", refresh_token: "ref-b" },
        id_token: fakeJwt({ sub: "222", email: "b@example.com" }),
      }),
    );
    const sw = await tracker.detectSwitch();
    assert.deepEqual(sw, {
      previousId: "sub:111",
      nextId: "sub:222",
      nextEmail: "b@example.com",
    });

    // Acknowledge completes switch; subsequent check is clean
    tracker.acknowledge(sw!.nextId);
    assert.equal(await tracker.detectSwitch(), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readAgyAccountFingerprint falls back to hashed refresh_token when id_token is absent", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-agy-acct-fb-"));
  const tokenFile = path.join(dir, "oauth.json");
  try {
    await writeFile(tokenFile, JSON.stringify({ token: { refresh_token: "secret-rt-1" } }));
    const fp1 = await readAgyAccountFingerprint(tokenFile, null);
    assert.ok(fp1?.id.startsWith("rt:"));
    assert.ok(!fp1!.id.includes("secret-rt-1"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
