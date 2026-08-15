import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { atomicReplaceFile, runRecovery } from "./recover-images.mjs";

const DEFAULT_ALLOWED_TEMPORARY_ROOTS = ["/var/folders"];

export async function atomicWrite(targetPath, content) {
  await atomicReplaceFile(targetPath, content);
}

export async function runGuardian({
  homeDir = homedir(),
  sessionRoots = [
    path.join(homeDir, ".codex", "sessions"),
    path.join(homeDir, ".codex", "archived_sessions"),
  ],
  allowedTemporaryRoots = DEFAULT_ALLOWED_TEMPORARY_ROOTS,
  now = () => new Date(),
  recovery = runRecovery,
} = {}) {
  const runtimeDir = path.join(homeDir, ".codex", "image-guardian");
  const startedAt = now().toISOString();
  try {
    const result = await recovery(sessionRoots, {
      allowedTemporaryRoots,
      dryRun: false,
      outputDir: path.join(runtimeDir, "archive"),
      recreateMissingPaths: true,
    });
    const status = {
      finishedAt: now().toISOString(),
      ok: true,
      startedAt,
      summary: result.summary,
    };
    await atomicWrite(
      path.join(runtimeDir, "last-run.log"),
      `${JSON.stringify(status, null, 2)}\n`,
    );
    return status;
  } catch (error) {
    const status = {
      error: error?.stack ?? String(error),
      finishedAt: now().toISOString(),
      ok: false,
      startedAt,
    };
    await atomicWrite(
      path.join(runtimeDir, "last-error.log"),
      `${JSON.stringify(status, null, 2)}\n`,
    );
    throw error;
  }
}

const currentModulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentModulePath) {
  runGuardian()
    .then((status) => {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error?.stack ?? String(error)}\n`);
      process.exitCode = 1;
    });
}
