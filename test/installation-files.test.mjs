import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plistPath = path.join(
  projectRoot,
  "launchd",
  "org.codex-image-guardian.agent.plist",
);
const installScript = path.join(projectRoot, "scripts", "install.zsh");
const uninstallScript = path.join(projectRoot, "scripts", "uninstall.zsh");
const startupWrapper = path.join(projectRoot, "src", "run-guardian.zsh");

async function plistValueAt(plistFile, key) {
  const { stdout } = await execFileAsync(
    "/usr/bin/plutil",
    ["-extract", key, "raw", plistFile],
  );
  return stdout.trim();
}

async function plistValue(key) {
  return plistValueAt(plistPath, key);
}

async function readPlist(plistFile) {
  const { stdout } = await execFileAsync(
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", plistFile],
  );
  return JSON.parse(stdout);
}

async function makeFailingLaunchctl(tempDir) {
  const fakeLaunchctl = path.join(tempDir, "launchctl-failure.zsh");
  await writeFile(
    fakeLaunchctl,
    "#!/bin/zsh\n/usr/bin/printf 'permission denied fixture\\n' >&2\nexit 77\n",
    { mode: 0o700 },
  );
  return fakeLaunchctl;
}

test("LaunchAgent plist parses to the required schedule and priorities", async () => {
  await execFileAsync("/usr/bin/plutil", ["-lint", plistPath]);
  assert.equal(await plistValue("Label"), "org.codex-image-guardian.agent");
  assert.equal(await plistValue("ProgramArguments.0"), "/bin/zsh");
  assert.equal(
    await plistValue("ProgramArguments.1"),
    "__CODEX_IMAGE_GUARDIAN_RUNTIME_DIR__/app/run-guardian.zsh",
  );
  assert.equal(await plistValue("RunAtLoad"), "true");
  assert.equal(await plistValue("StartInterval"), "300");
  assert.equal(await plistValue("ProcessType"), "Background");
  assert.equal(await plistValue("LowPriorityIO"), "true");
  assert.equal(await plistValue("Nice"), "10");
  assert.equal(await plistValue("StandardOutPath"), "/dev/null");
  assert.equal(await plistValue("StandardErrorPath"), "/dev/null");
});

test("install dry-run names only approved production targets", async () => {
  const { stderr, stdout } = await execFileAsync("/bin/zsh", [installScript, "--dry-run"]);
  assert.equal(stderr, "");
  assert.ok(stdout.includes(path.join(os.homedir(), ".codex", "image-guardian")));
  assert.ok(
    stdout.includes(
      path.join(
        os.homedir(),
        "Library",
        "LaunchAgents",
        "org.codex-image-guardian.agent.plist",
      ),
    ),
  );
  assert.doesNotMatch(stdout, /path\/to\/unrelated-project/);
});

test("install relies on RunAtLoad instead of killing and restarting the new job", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-launch-sequence-test-"));
  const runtimeDir = path.join(tempDir, "runtime");
  const launchAgentsDir = path.join(tempDir, "LaunchAgents");
  const callLog = path.join(tempDir, "launchctl-calls.log");
  const fakeLaunchctl = path.join(tempDir, "launchctl-sequence.zsh");
  await writeFile(
    fakeLaunchctl,
    [
      "#!/bin/zsh",
      "/usr/bin/printf '%s\\n' \"$*\" >> \"$GUARDIAN_FAKE_LOG\"",
      "if [[ \"$1\" == \"print\" ]]; then",
      "  /usr/bin/printf 'Could not find service fixture\\n' >&2",
      "  exit 113",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );

  await execFileAsync("/bin/zsh", [installScript], {
    env: {
      ...process.env,
      CODEX_IMAGE_GUARDIAN_LAUNCHCTL: fakeLaunchctl,
      CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR: launchAgentsDir,
      CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
      GUARDIAN_FAKE_LOG: callLog,
    },
  });

  const calls = await readFile(callLog, "utf8");
  assert.match(calls, /^print /m);
  assert.match(calls, /^bootstrap /m);
  assert.doesNotMatch(calls, /^kickstart /m);
  const installedPlist = await readPlist(
    path.join(launchAgentsDir, "org.codex-image-guardian.agent.plist"),
  );
  assert.deepEqual(
    installedPlist.ProgramArguments,
    ["/bin/zsh", path.join(runtimeDir, "app", "run-guardian.zsh")],
  );
});

test("uninstall removes runtime code while preserving archive and status", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-uninstall-test-"));
  const runtimeDir = path.join(tempDir, "runtime");
  const appDir = path.join(runtimeDir, "app");
  const archiveDir = path.join(runtimeDir, "archive");
  const launchAgentsDir = path.join(tempDir, "LaunchAgents");
  const installedPlist = path.join(
    launchAgentsDir,
    "org.codex-image-guardian.agent.plist",
  );
  await mkdir(appDir, { recursive: true });
  await mkdir(archiveDir, { recursive: true });
  await mkdir(launchAgentsDir, { recursive: true });
  for (const filename of ["recover-images.mjs", "run-guardian.mjs", "run-guardian.zsh"]) {
    await writeFile(path.join(appDir, filename), "runtime");
  }
  await writeFile(path.join(archiveDir, "sentinel.png"), "archive");
  await writeFile(path.join(runtimeDir, "last-run.log"), "status");
  await writeFile(installedPlist, "plist");

  const { stdout } = await execFileAsync("/bin/zsh", [uninstallScript], {
    env: {
      ...process.env,
      CODEX_IMAGE_GUARDIAN_LAUNCHCTL: "/usr/bin/true",
      CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR: launchAgentsDir,
      CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
    },
  });

  for (const filename of ["recover-images.mjs", "run-guardian.mjs", "run-guardian.zsh"]) {
    await assert.rejects(access(path.join(appDir, filename)));
  }
  await assert.rejects(access(installedPlist));
  assert.equal(await readFile(path.join(archiveDir, "sentinel.png"), "utf8"), "archive");
  assert.equal(await readFile(path.join(runtimeDir, "last-run.log"), "utf8"), "status");
  assert.match(stdout, /图片归档已保留/);
});

test("install aborts before changing files on an unknown launchctl error", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-install-error-test-"));
  const runtimeDir = path.join(tempDir, "runtime");
  const appDir = path.join(runtimeDir, "app");
  const launchAgentsDir = path.join(tempDir, "LaunchAgents");
  const installedEngine = path.join(appDir, "recover-images.mjs");
  const installedPlist = path.join(
    launchAgentsDir,
    "org.codex-image-guardian.agent.plist",
  );
  await mkdir(appDir, { recursive: true });
  await mkdir(launchAgentsDir, { recursive: true });
  await writeFile(installedEngine, "original-engine");
  await writeFile(installedPlist, "original-plist");
  const fakeLaunchctl = await makeFailingLaunchctl(tempDir);

  await assert.rejects(
    execFileAsync("/bin/zsh", [installScript], {
      env: {
        ...process.env,
        CODEX_IMAGE_GUARDIAN_LAUNCHCTL: fakeLaunchctl,
        CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR: launchAgentsDir,
        CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
      },
    }),
    /permission denied fixture/,
  );

  assert.equal(await readFile(installedEngine, "utf8"), "original-engine");
  assert.equal(await readFile(installedPlist, "utf8"), "original-plist");
});

test("uninstall preserves loaded files on an unknown launchctl error", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-uninstall-error-test-"));
  const runtimeDir = path.join(tempDir, "runtime");
  const appDir = path.join(runtimeDir, "app");
  const launchAgentsDir = path.join(tempDir, "LaunchAgents");
  const installedEngine = path.join(appDir, "recover-images.mjs");
  const installedPlist = path.join(
    launchAgentsDir,
    "org.codex-image-guardian.agent.plist",
  );
  await mkdir(appDir, { recursive: true });
  await mkdir(launchAgentsDir, { recursive: true });
  await writeFile(installedEngine, "installed-engine");
  await writeFile(installedPlist, "installed-plist");
  const fakeLaunchctl = await makeFailingLaunchctl(tempDir);

  await assert.rejects(
    execFileAsync("/bin/zsh", [uninstallScript], {
      env: {
        ...process.env,
        CODEX_IMAGE_GUARDIAN_LAUNCHCTL: fakeLaunchctl,
        CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR: launchAgentsDir,
        CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
      },
    }),
    /permission denied fixture/,
  );

  assert.equal(await readFile(installedEngine, "utf8"), "installed-engine");
  assert.equal(await readFile(installedPlist, "utf8"), "installed-plist");
});

test("startup wrapper atomically records a missing Node.js failure", async () => {
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-startup-test-"));

  await assert.rejects(
    execFileAsync("/bin/zsh", [startupWrapper], {
      env: {
        ...process.env,
        CODEX_IMAGE_GUARDIAN_NODE: path.join(runtimeDir, "missing-node"),
        CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
      },
    }),
  );

  const status = JSON.parse(await readFile(path.join(runtimeDir, "last-error.log"), "utf8"));
  assert.equal(status.ok, false);
  assert.match(status.error, /Node\.js 可执行文件不存在/);
  assert.deepEqual(
    (await readdir(runtimeDir)).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("startup wrapper records a missing guardian module failure", async () => {
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "codex-image-module-test-"));

  await assert.rejects(
    execFileAsync("/bin/zsh", [startupWrapper], {
      env: {
        ...process.env,
        CODEX_IMAGE_GUARDIAN_NODE: "/opt/homebrew/opt/node@24/bin/node",
        CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
      },
    }),
  );

  const status = JSON.parse(await readFile(path.join(runtimeDir, "last-error.log"), "utf8"));
  assert.equal(status.ok, false);
  assert.match(status.error, /守护程序模块不存在/);
});
