import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runGuardian } from "../src/run-guardian.mjs";

async function makeFixture() {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-guardian-test-"));
  const sessionRoot = path.join(homeDir, "sessions");
  const allowedRoot = path.join(homeDir, "var", "folders");
  const originalPath = path.join(allowedRoot, "T", "codex-clipboard-guardian.png");
  const imageBytes = Buffer.from("guardian-image");
  const sessionRecord = {
    timestamp: "2026-08-14T00:00:00.000Z",
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: `<image name=[Image #1] path="${originalPath}">`,
        },
        {
          type: "input_image",
          image_url: `data:image/png;base64,${imageBytes.toString("base64")}`,
        },
      ],
    },
  };
  await mkdir(sessionRoot, { recursive: true });
  await mkdir(allowedRoot, { recursive: true });
  await writeFile(path.join(sessionRoot, "session.jsonl"), `${JSON.stringify(sessionRecord)}\n`);
  return {
    allowedRoot,
    homeDir,
    imageBytes,
    originalPath,
    runtimeDir: path.join(homeDir, ".codex", "image-guardian"),
    sessionRoot,
  };
}

test("restores an eligible missing image and atomically replaces last-run.log", async () => {
  const fixture = await makeFixture();

  const result = await runGuardian({
    homeDir: fixture.homeDir,
    sessionRoots: [fixture.sessionRoot],
    allowedTemporaryRoots: [fixture.allowedRoot],
    now: () => new Date("2026-08-14T00:00:00.000Z"),
  });

  assert.equal(result.ok, true);
  assert.equal(result.summary.recreatedPaths, 1);
  assert.deepEqual(await readFile(fixture.originalPath), fixture.imageBytes);
  const status = JSON.parse(
    await readFile(path.join(fixture.runtimeDir, "last-run.log"), "utf8"),
  );
  assert.equal(status.ok, true);
  assert.equal(status.finishedAt, "2026-08-14T00:00:00.000Z");
  assert.deepEqual(
    (await readdir(fixture.runtimeDir)).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("a second run replaces rather than appends the status log", async () => {
  const fixture = await makeFixture();
  const commonOptions = {
    homeDir: fixture.homeDir,
    sessionRoots: [fixture.sessionRoot],
    allowedTemporaryRoots: [fixture.allowedRoot],
  };
  await runGuardian({
    ...commonOptions,
    now: () => new Date("2026-08-14T00:00:00.000Z"),
  });
  await runGuardian({
    ...commonOptions,
    now: () => new Date("2026-08-14T00:05:00.000Z"),
  });

  const text = await readFile(path.join(fixture.runtimeDir, "last-run.log"), "utf8");
  assert.equal(JSON.parse(text).finishedAt, "2026-08-14T00:05:00.000Z");
  assert.equal(text.trim().split("\n").filter((line) => line.startsWith("{")).length, 1);
});

test("writes last-error.log and propagates a recovery failure", async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-guardian-error-test-"));
  const runtimeDir = path.join(homeDir, ".codex", "image-guardian");

  await assert.rejects(
    runGuardian({
      homeDir,
      now: () => new Date("2026-08-14T00:00:00.000Z"),
      recovery: async () => {
        throw new Error("fixture failure");
      },
    }),
    /fixture failure/,
  );

  const status = JSON.parse(await readFile(path.join(runtimeDir, "last-error.log"), "utf8"));
  assert.equal(status.ok, false);
  assert.match(status.error, /fixture failure/);
  assert.deepEqual(
    (await readdir(runtimeDir)).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("refuses to write status through a symlinked runtime directory", async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-runtime-link-test-"));
  const outsideDir = path.join(homeDir, "outside");
  const codexDir = path.join(homeDir, ".codex");
  await mkdir(outsideDir, { recursive: true });
  await mkdir(codexDir, { recursive: true });
  await symlink(outsideDir, path.join(codexDir, "image-guardian"));

  await assert.rejects(
    runGuardian({
      homeDir,
      now: () => new Date("2026-08-14T00:00:00.000Z"),
      recovery: async () => ({ summary: { recreatedPaths: 0 } }),
    }),
    /符号链接|symbolic link/i,
  );
  await assert.rejects(access(path.join(outsideDir, "last-run.log")));
});
