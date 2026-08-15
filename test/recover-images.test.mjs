import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  buildRecoveryPlan,
  collectJsonlFiles,
  executeRecovery,
  scanSessionFiles,
} from "../src/recover-images.mjs";

const execFileAsync = promisify(execFile);

async function makeTempDir() {
  return mkdtemp(path.join(os.tmpdir(), "codex-image-recovery-test-"));
}

function userImageRecord(originalPath, bytes, timestamp = "2026-08-14T00:00:00.000Z") {
  return {
    timestamp,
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
          image_url: `data:image/png;base64,${bytes.toString("base64")}`,
        },
        {
          type: "input_text",
          text: "</image>",
        },
      ],
    },
  };
}

function userImageOnlyRecord(bytes, timestamp = "2026-08-14T00:00:01.000Z") {
  return {
    timestamp,
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{
        type: "input_image",
        image_url: `data:image/png;base64,${bytes.toString("base64")}`,
      }],
    },
  };
}

function candidate(originalPath, bytes) {
  return {
    originalPath,
    mimeType: "image/png",
    extension: "png",
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sourceRefs: [{ sessionPath: "fixture.jsonl", line: 1 }],
  };
}

test("pairs an image only with a preceding path in the same user message", async () => {
  const tempDir = await makeTempDir();
  const fixture = {
    originalPath: path.join(tempDir, "missing", "codex-clipboard-image.png"),
    sessionPath: path.join(tempDir, "session.jsonl"),
  };
  const record = userImageRecord(fixture.originalPath, Buffer.from("image-one"));
  await writeFile(fixture.sessionPath, `${JSON.stringify(record)}\n`);

  const scan = await scanSessionFiles([fixture.sessionPath]);

  assert.equal(scan.embeddedImageCount, 1);
  assert.equal(scan.candidates.length, 1);
  assert.equal(scan.candidates[0].originalPath, fixture.originalPath);
});

test("does not pair an image with a path marker from a preceding user message", async () => {
  const tempDir = await makeTempDir();
  const sessionPath = path.join(tempDir, "session.jsonl");
  const originalPath = path.join(tempDir, "missing", "codex-clipboard-image.png");
  const pathOnlyRecord = userImageRecord(originalPath, Buffer.from("first-image"));
  pathOnlyRecord.payload.content = [pathOnlyRecord.payload.content[0]];
  const imageOnlyRecord = userImageOnlyRecord(Buffer.from("second-image"));
  await writeFile(sessionPath, `${JSON.stringify(pathOnlyRecord)}\n${JSON.stringify(imageOnlyRecord)}\n`);

  const scan = await scanSessionFiles([sessionPath]);

  assert.equal(scan.candidates.length, 0);
  assert.equal(scan.unpairedImages.length, 1);
  assert.equal(scan.unpairedImages[0].sourceRefs[0].line, 2);
});

test("rejects one path mapped to different image bytes", () => {
  const originalPath = "/var/folders/example/T/codex-clipboard-conflict.png";
  const plan = buildRecoveryPlan([
    candidate(originalPath, Buffer.from("image-one")),
    candidate(originalPath, Buffer.from("image-two")),
  ]);

  assert.equal(plan.recoverable.length, 0);
  assert.equal(plan.conflicts.length, 1);
});

test("archives every valid conflicting image while refusing path reconstruction", () => {
  const originalPath = "/var/folders/example/T/codex-clipboard-conflict.png";
  const plan = buildRecoveryPlan([
    candidate(originalPath, Buffer.from("conflict-one")),
    candidate(originalPath, Buffer.from("conflict-two")),
  ]);

  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.recoverable.length, 0);
  assert.equal(plan.exportable.length, 2);
  assert.deepEqual(
    plan.exportable.map((image) => image.sha256).sort(),
    [
      createHash("sha256").update("conflict-one").digest("hex"),
      createHash("sha256").update("conflict-two").digest("hex"),
    ].sort(),
  );
});

test("keeps per-path sources isolated when identical content is archived once", () => {
  const first = candidate(
    "/var/folders/example/T/codex-clipboard-first.png",
    Buffer.from("shared-image"),
  );
  const second = candidate(
    "/var/folders/example/T/codex-clipboard-second.png",
    Buffer.from("shared-image"),
  );
  second.sourceRefs = [{ sessionPath: "second.jsonl", line: 9 }];

  const plan = buildRecoveryPlan([first, second]);

  assert.equal(plan.exportable.length, 1);
  assert.equal(plan.exportable[0].sourceRefs.length, 2);
  assert.equal(plan.recoverable[0].sourceRefs.length, 1);
  assert.equal(plan.recoverable[1].sourceRefs.length, 1);
});

test("archives but never overwrites an existing mismatched path", async () => {
  const tempDir = await makeTempDir();
  const originalPath = path.join(tempDir, "original", "codex-clipboard-image.png");
  const outputDir = path.join(tempDir, "output");
  const expectedBytes = Buffer.from("new-image");
  await mkdir(path.dirname(originalPath), { recursive: true });
  await writeFile(originalPath, "existing");
  const plan = buildRecoveryPlan([candidate(originalPath, expectedBytes)]);

  const result = await executeRecovery(plan, {
    dryRun: false,
    outputDir,
    recreateMissingPaths: true,
  });

  assert.equal(result.existingMismatched.length, 1);
  assert.equal(await readFile(originalPath, "utf8"), "existing");
  assert.deepEqual(
    await readFile(path.join(outputDir, "images", `${result.durable[0].sha256}.png`)),
    expectedBytes,
  );
});

test("reconstructs only a missing codex-clipboard path under an allowed root", async () => {
  const tempDir = await makeTempDir();
  const allowedRoot = path.join(tempDir, "var", "folders");
  const originalPath = path.join(allowedRoot, "T", "codex-clipboard-image.png");
  const expectedBytes = Buffer.from("recoverable-image");
  await mkdir(allowedRoot, { recursive: true });
  const plan = buildRecoveryPlan([candidate(originalPath, expectedBytes)]);

  const result = await executeRecovery(plan, {
    outputDir: path.join(tempDir, "output"),
    recreateMissingPaths: true,
    allowedTemporaryRoots: [allowedRoot],
  });

  assert.equal(result.recreated.length, 1);
  assert.deepEqual(await readFile(originalPath), expectedBytes);
});

test("rejects a codex clipboard path whose parent symlink resolves outside the allowed root", async () => {
  const tempDir = await makeTempDir();
  const allowedRoot = path.join(tempDir, "var", "folders");
  const outsideDir = path.join(tempDir, "outside");
  const symlinkPath = path.join(allowedRoot, "T", "redirect");
  const outsidePath = path.join(outsideDir, "codex-clipboard-image.png");
  const originalPath = path.join(symlinkPath, "codex-clipboard-image.png");
  const expectedBytes = Buffer.from("symlink-escape-image");
  await mkdir(path.dirname(symlinkPath), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(outsideDir, symlinkPath);
  const plan = buildRecoveryPlan([candidate(originalPath, expectedBytes)]);

  const result = await executeRecovery(plan, {
    outputDir: path.join(tempDir, "output"),
    recreateMissingPaths: true,
    allowedTemporaryRoots: [allowedRoot],
  });

  assert.equal(result.ineligible.length, 1);
  await assert.rejects(access(outsidePath));
});

test("rejects relative clipboard paths even when cwd would resolve them under an allowed root", async () => {
  const moduleUrl = new URL("../src/recover-images.mjs", import.meta.url).href;
  const script = `
    import { executeRecovery } from ${JSON.stringify(moduleUrl)};
    const image = {
      originalPath: "var/folders/codex-clipboard-relative.png",
      mimeType: "image/png",
      extension: "png",
      bytes: Buffer.from("relative"),
      sha256: "fixture",
      sourceRefs: [],
    };
    const result = await executeRecovery(
      { conflicts: [], exportable: [], recoverable: [image] },
      {
        allowedTemporaryRoots: ["/var/folders"],
        dryRun: true,
        outputDir: "/tmp/codex-image-relative-dry-run",
        recreateMissingPaths: true,
      },
    );
    process.stdout.write(JSON.stringify({
      ineligible: result.ineligible.length,
      wouldRecreate: result.wouldRecreate.length,
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: "/",
  });

  assert.deepEqual(JSON.parse(stdout), { ineligible: 1, wouldRecreate: 0 });
});

test("refuses to archive through a symlinked images directory", async () => {
  const tempDir = await makeTempDir();
  const outputDir = path.join(tempDir, "archive");
  const outsideDir = path.join(tempDir, "outside");
  await mkdir(outputDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(outsideDir, path.join(outputDir, "images"));
  const image = candidate(
    path.join(tempDir, "missing", "codex-clipboard-image.png"),
    Buffer.from("archive-escape"),
  );

  await assert.rejects(
    executeRecovery(
      { conflicts: [], exportable: [image], recoverable: [] },
      { dryRun: false, outputDir, recreateMissingPaths: false },
    ),
    /符号链接|symbolic link|unsafe/i,
  );
  await assert.rejects(access(path.join(outsideDir, `${image.sha256}.png`)));
});

test("does not collect a session file reached through a symlink", async () => {
  const tempDir = await makeTempDir();
  const sessionRoot = path.join(tempDir, "sessions");
  const outsideFile = path.join(tempDir, "outside.jsonl");
  await mkdir(sessionRoot, { recursive: true });
  await writeFile(outsideFile, `${JSON.stringify(userImageOnlyRecord(Buffer.from("outside")))}\n`);
  await symlink(outsideFile, path.join(sessionRoot, "linked.jsonl"));

  assert.deepEqual(await collectJsonlFiles([sessionRoot]), []);
});

test("refuses to scan a session path that is itself a symlink", async () => {
  const tempDir = await makeTempDir();
  const outsideFile = path.join(tempDir, "outside.jsonl");
  const linkedFile = path.join(tempDir, "linked.jsonl");
  await writeFile(outsideFile, `${JSON.stringify(userImageOnlyRecord(Buffer.from("outside")))}\n`);
  await symlink(outsideFile, linkedFile);

  await assert.rejects(scanSessionFiles([linkedFile]), /符号链接|symbolic link/i);
});

test("does not reconstruct an ordinary attachment outside the allowed root", async () => {
  const tempDir = await makeTempDir();
  const allowedRoot = path.join(tempDir, "var", "folders");
  const outsidePath = path.join(tempDir, "attachments", "ordinary-image.png");
  const plan = buildRecoveryPlan([candidate(outsidePath, Buffer.from("attachment"))]);

  const result = await executeRecovery(plan, {
    outputDir: path.join(tempDir, "output"),
    recreateMissingPaths: true,
    allowedTemporaryRoots: [allowedRoot],
  });

  assert.equal(result.ineligible.length, 1);
  await assert.rejects(access(outsidePath));
});
