# Codex Image Guardian Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build, install, and verify a macOS LaunchAgent that automatically reconstructs missing Codex clipboard images from embedded local session data every five minutes.

**Architecture:** A dependency-free Node.js recovery engine scans Codex JSONL sessions and writes a content-addressed archive while reconstructing only eligible missing `/var/folders` clipboard paths. A small guardian entry point fixes runtime paths, atomically replaces bounded status logs, and is launched by a low-priority per-user LaunchAgent. Shell scripts install or stop only the named job and preserve the archive by default.

**Tech Stack:** Node.js 24 built-in modules, `node:test`, zsh, macOS `launchd`, property lists, SHA-256.

## Global Constraints

- Development files live only under `$HOME/path/to/codex-image-guardian`.
- Installed runtime files live under `$HOME/.codex/image-guardian`.
- The LaunchAgent plist lives at `$HOME/Library/LaunchAgents/org.codex-image-guardian.agent.plist`.
- Session sources `$HOME/.codex/sessions` and `$HOME/.codex/archived_sessions` are read-only.
- Never edit Codex session JSONL files or the Codex application bundle.
- Never overwrite an existing image path, including one whose hash differs from the embedded image.
- Reconstruct only missing paths under `/var/folders` whose basename starts with `codex-clipboard-`.
- Skip and report conflicting path-to-content mappings, malformed JSONL records, and paths outside the allowed scope.
- Run at login and every 300 seconds with `ProcessType=Background`, `LowPriorityIO=true`, and `Nice=10`.
- Keep bounded latest-run and latest-error logs; do not append an unbounded log.
- Do not use the network.

---

## File Structure

- `package.json` — defines the dependency-free test command and Node version floor.
- `src/recover-images.mjs` — parses sessions, builds conflict-safe recovery plans, archives images, reconstructs eligible missing paths, and exposes the CLI/API.
- `test/recover-images.test.mjs` — unit tests message pairing, conflict handling, archive creation, safe-path filtering, and no-overwrite behavior.
- `src/run-guardian.mjs` — invokes the engine with fixed production roots and atomically replaces bounded status logs.
- `src/run-guardian.zsh` — checks the fixed Node.js and guardian paths before handing off, recording startup failures without unbounded output.
- `test/run-guardian.test.mjs` — unit tests successful restoration, atomic log replacement, failure reporting, and repeat execution.
- `launchd/org.codex-image-guardian.agent.plist` — declares the per-user low-priority five-minute job.
- `scripts/install.zsh` — validates and installs runtime files and the LaunchAgent idempotently.
- `scripts/uninstall.zsh` — unloads and removes only the LaunchAgent/runtime code while preserving the archive.
- `test/installation-files.test.mjs` — validates plist keys, fixed paths, dry-run output, and archive-preserving uninstall behavior.
- `README.md` — documents status inspection, manual run, refresh expectations, and uninstall behavior.

### Task 1: Recovery Engine and Safety Tests

**Files:**
- Create: `package.json`
- Create: `src/recover-images.mjs`
- Create: `test/recover-images.test.mjs`

**Interfaces:**
- Consumes: Codex JSONL files containing user `response_item` messages with `input_text` path markers and `input_image` data URLs.
- Produces: `scanSessionFiles(sessionFiles: string[])`, `buildRecoveryPlan(candidates, unpairedImages?)`, `executeRecovery(plan, options)`, and `runRecovery(inputs, options)` exports. `runRecovery` returns `{ summary, scan, plan, execution }`.

- [ ] **Step 1: Add the test runner metadata**

Create `package.json`:

```json
{
  "name": "codex-image-guardian",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "engines": {
    "node": ">=24"
  },
  "scripts": {
    "test": "node --test test/*.test.mjs"
  }
}
```

- [ ] **Step 2: Write the recovery safety tests before adding the engine**

Create `test/recover-images.test.mjs` with synthetic session helpers and these assertions:

```js
test("pairs an image only with a preceding path in the same user message", async () => {
  const scan = await scanSessionFiles([fixture.sessionPath]);
  assert.equal(scan.embeddedImageCount, 1);
  assert.equal(scan.candidates[0].originalPath, fixture.originalPath);
});

test("rejects one path mapped to different image bytes", () => {
  const plan = buildRecoveryPlan(conflictingCandidates);
  assert.equal(plan.recoverable.length, 0);
  assert.equal(plan.conflicts.length, 1);
});

test("archives but never overwrites an existing mismatched path", async () => {
  const result = await executeRecovery(plan, options);
  assert.equal(result.existingMismatched.length, 1);
  assert.equal(await readFile(originalPath, "utf8"), "existing");
});

test("reconstructs only a missing codex-clipboard path under an allowed root", async () => {
  const result = await executeRecovery(plan, {
    outputDir,
    recreateMissingPaths: true,
    allowedTemporaryRoots: [allowedRoot],
  });
  assert.equal(result.recreated.length, 1);
  assert.deepEqual(await readFile(originalPath), expectedBytes);
});

test("does not reconstruct an ordinary attachment outside the allowed root", async () => {
  const result = await executeRecovery(plan, {
    outputDir,
    recreateMissingPaths: true,
    allowedTemporaryRoots: [allowedRoot],
  });
  assert.equal(result.ineligible.length, 1);
  await assert.rejects(access(outsidePath));
});
```

Reuse the existing synthetic-record helper from the previously verified test file, but keep all fixtures inside a fresh `mkdtemp` directory.

- [ ] **Step 3: Run the tests and confirm the missing module failure**

Run:

```bash
/opt/homebrew/opt/node@24/bin/npm test
```

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/recover-images.mjs`.

- [ ] **Step 4: Add the tested recovery engine and a programmatic orchestration API**

Port the verified recovery implementation into `src/recover-images.mjs`. Preserve strict base64 validation, per-message path pairing, SHA-256 content addressing, exclusive writes with `flag: "wx"`, and the `/var/folders` plus `codex-clipboard-` eligibility check.

Extract the CLI orchestration into this exported function so the guardian can call it without spawning another process:

```js
export async function runRecovery(inputs, options) {
  const sessionFiles = await collectJsonlFiles(inputs);
  const scan = await scanSessionFiles(sessionFiles);
  const plan = buildRecoveryPlan(scan.candidates, scan.unpairedImages);
  const execution = await executeRecovery(plan, options);
  const summary = buildSummary(sessionFiles, scan, plan, execution);
  await writeReports(options.outputDir, options.dryRun, summary, scan, plan, execution);
  return { execution, plan, scan, sessionFiles, summary };
}
```

The CLI calls `runRecovery(options.inputs, options)` and prints only `result.summary`. `collectJsonlFiles` must treat a missing optional session root as an empty input rather than failing the entire run, while still failing on unreadable paths that do exist.

- [ ] **Step 5: Run the recovery tests**

Run:

```bash
/opt/homebrew/opt/node@24/bin/npm test
```

Expected: all recovery tests PASS.

- [ ] **Step 6: Commit the recovery engine**

```bash
git add package.json src/recover-images.mjs test/recover-images.test.mjs
git commit -m "feat: add conflict-safe image recovery engine"
```

### Task 2: Guardian Runner and Bounded Status Logs

**Files:**
- Create: `src/run-guardian.mjs`
- Create: `test/run-guardian.test.mjs`

**Interfaces:**
- Consumes: `runRecovery(inputs, options)` from Task 1.
- Produces: `atomicWrite(targetPath: string, content: string)` and `runGuardian(options?)`. The production defaults derive session roots and runtime paths from `os.homedir()`; tests inject temporary roots and a recovery function.

- [ ] **Step 1: Write failing runner tests**

Create `test/run-guardian.test.mjs` with these behaviors:

```js
test("restores an eligible missing image and atomically replaces last-run.log", async () => {
  const result = await runGuardian({
    homeDir,
    sessionRoots: [sessionRoot],
    allowedTemporaryRoots: [allowedRoot],
    now: () => new Date("2026-08-14T00:00:00.000Z"),
  });
  assert.equal(result.ok, true);
  assert.equal(result.summary.recreatedPaths, 1);
  const status = JSON.parse(await readFile(path.join(runtimeDir, "last-run.log"), "utf8"));
  assert.equal(status.ok, true);
  assert.equal(status.finishedAt, "2026-08-14T00:00:00.000Z");
  assert.deepEqual(await readdir(runtimeDir).then((names) => names.filter((name) => name.includes(".tmp-"))), []);
});

test("a second run replaces rather than appends the status log", async () => {
  await runGuardian(optionsAtFirstTime);
  await runGuardian(optionsAtSecondTime);
  const text = await readFile(lastRunPath, "utf8");
  assert.equal(JSON.parse(text).finishedAt, "2026-08-14T00:05:00.000Z");
  assert.equal(text.trim().split("\n").filter((line) => line.startsWith("{")).length, 1);
});

test("writes last-error.log and propagates a recovery failure", async () => {
  await assert.rejects(
    runGuardian({ homeDir, recovery: async () => { throw new Error("fixture failure"); } }),
    /fixture failure/,
  );
  const status = JSON.parse(await readFile(path.join(runtimeDir, "last-error.log"), "utf8"));
  assert.equal(status.ok, false);
  assert.match(status.error, /fixture failure/);
});
```

- [ ] **Step 2: Run runner tests and confirm failure**

Run:

```bash
/opt/homebrew/opt/node@24/bin/node --test test/run-guardian.test.mjs
```

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/run-guardian.mjs`.

- [ ] **Step 3: Implement atomic state replacement and fixed defaults**

Implement `src/run-guardian.mjs` around these exact defaults:

```js
const DEFAULT_ALLOWED_TEMPORARY_ROOTS = ["/var/folders"];

export async function atomicWrite(targetPath, content) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.tmp-${process.pid}`;
  try {
    await writeFile(temporaryPath, content, { mode: 0o600 });
    await rename(temporaryPath, targetPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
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
    const status = { finishedAt: now().toISOString(), ok: true, startedAt, summary: result.summary };
    await atomicWrite(path.join(runtimeDir, "last-run.log"), `${JSON.stringify(status, null, 2)}\n`);
    return status;
  } catch (error) {
    const status = {
      error: error?.stack ?? String(error),
      finishedAt: now().toISOString(),
      ok: false,
      startedAt,
    };
    await atomicWrite(path.join(runtimeDir, "last-error.log"), `${JSON.stringify(status, null, 2)}\n`);
    throw error;
  }
}
```

Add a direct-module guard that prints the successful status once and exits nonzero on failure without appending additional files.

- [ ] **Step 4: Run the full test suite**

Run:

```bash
/opt/homebrew/opt/node@24/bin/npm test
```

Expected: all tests PASS and no `.tmp-*` files remain in fixtures.

- [ ] **Step 5: Commit the guardian runner**

```bash
git add src/run-guardian.mjs test/run-guardian.test.mjs
git commit -m "feat: add bounded image guardian runner"
```

### Task 3: LaunchAgent and Idempotent Installation

**Files:**
- Create: `launchd/org.codex-image-guardian.agent.plist`
- Create: `src/run-guardian.zsh`
- Create: `scripts/install.zsh`
- Create: `scripts/uninstall.zsh`
- Create: `test/installation-files.test.mjs`

**Interfaces:**
- Consumes: `src/recover-images.mjs` and `src/run-guardian.mjs` from Tasks 1–2.
- Produces: runtime copies under `~/.codex/image-guardian/app`, the named plist under `~/Library/LaunchAgents`, and the loaded label `org.codex-image-guardian.agent` in `gui/$(id -u)`.

- [ ] **Step 1: Write failing installation-file tests**

Create `test/installation-files.test.mjs`:

```js
test("LaunchAgent plist is valid and has the required schedule and priorities", async () => {
  await execFileAsync("/usr/bin/plutil", ["-lint", plistPath]);
  async function value(key) {
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-extract", key, "raw", plistPath]);
    return stdout.trim();
  }
  assert.equal(await value("Label"), "org.codex-image-guardian.agent");
  assert.equal(await value("ProgramArguments.0"), "/bin/zsh");
  assert.equal(await value("ProgramArguments.1"), "__CODEX_IMAGE_GUARDIAN_RUNTIME_DIR__/app/run-guardian.zsh");
  assert.equal(await value("RunAtLoad"), "true");
  assert.equal(await value("StartInterval"), "300");
  assert.equal(await value("ProcessType"), "Background");
  assert.equal(await value("LowPriorityIO"), "true");
  assert.equal(await value("Nice"), "10");
});

test("install dry-run names only the approved runtime and LaunchAgent targets", async () => {
  const { stdout } = await execFileAsync("/bin/zsh", [installScript, "--dry-run"]);
  assert.match(stdout, /\$HOME\/\.codex\/image-guardian/);
  assert.match(stdout, /\$HOME\/Library\/LaunchAgents\/org\.codex-image-guardian\.agent\.plist/);
  assert.doesNotMatch(stdout, /Documents\/New project/);
});

test("uninstall preserves the archive by default", async () => {
  const runtimeDir = path.join(tempDir, "runtime");
  const launchAgentsDir = path.join(tempDir, "LaunchAgents");
  await mkdir(path.join(runtimeDir, "app"), { recursive: true });
  await mkdir(path.join(runtimeDir, "archive"), { recursive: true });
  await mkdir(launchAgentsDir, { recursive: true });
  await writeFile(path.join(runtimeDir, "app", "run-guardian.mjs"), "runtime");
  await writeFile(path.join(runtimeDir, "archive", "sentinel.png"), "archive");
  await writeFile(path.join(launchAgentsDir, "org.codex-image-guardian.agent.plist"), "plist");
  const { stdout } = await execFileAsync("/bin/zsh", [uninstallScript], {
    env: {
      ...process.env,
      CODEX_IMAGE_GUARDIAN_LAUNCHCTL: "/usr/bin/true",
      CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR: launchAgentsDir,
      CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: runtimeDir,
    },
  });
  await assert.rejects(access(path.join(runtimeDir, "app", "run-guardian.mjs")));
  assert.equal(await readFile(path.join(runtimeDir, "archive", "sentinel.png"), "utf8"), "archive");
  assert.match(stdout, /archive is preserved/);
});

test("startup wrapper records a missing Node.js failure in a bounded error log", async () => {
  await assert.rejects(execFileAsync("/bin/zsh", [startupWrapper], {
    env: {
      ...process.env,
      CODEX_IMAGE_GUARDIAN_NODE: path.join(tempDir, "missing-node"),
      CODEX_IMAGE_GUARDIAN_RUNTIME_DIR: tempDir,
    },
  }));
  const status = JSON.parse(await readFile(path.join(tempDir, "last-error.log"), "utf8"));
  assert.equal(status.ok, false);
  assert.match(status.error, /Node\.js executable is missing/);
});
```

- [ ] **Step 2: Run the installation-file tests and confirm failure**

Run:

```bash
/opt/homebrew/opt/node@24/bin/node --test test/installation-files.test.mjs
```

Expected: FAIL because the plist and scripts do not exist.

- [ ] **Step 3: Create the LaunchAgent plist**

Create `launchd/org.codex-image-guardian.agent.plist` with `Label`, `ProgramArguments`, `RunAtLoad`, `StartInterval`, `ProcessType`, `LowPriorityIO`, and `Nice`. `ProgramArguments` must contain exactly:

```xml
<array>
  <string>/bin/zsh</string>
  <string>__CODEX_IMAGE_GUARDIAN_RUNTIME_DIR__/app/run-guardian.zsh</string>
</array>
```

Set `StandardOutPath` and `StandardErrorPath` to `/dev/null`; the guardian itself owns the bounded status logs.

- [ ] **Step 4: Create the idempotent install and archive-preserving uninstall scripts**

Create `src/run-guardian.zsh` with production defaults for `/opt/homebrew/opt/node@24/bin/node` and `$HOME/.codex/image-guardian`. Permit `CODEX_IMAGE_GUARDIAN_NODE` and `CODEX_IMAGE_GUARDIAN_RUNTIME_DIR` overrides only so tests can use isolated fixtures. Before invoking Node, verify the executable and `app/run-guardian.mjs` exist. On either startup failure, write one JSON object through a temporary file and atomically replace `last-error.log`, then exit nonzero. On success, run:

```zsh
exec "$guardian_node" "$guardian_runtime_dir/app/run-guardian.mjs"
```

`scripts/install.zsh` must:

1. Derive `project_root` from its own location.
2. Print the exact source and target paths and exit without writing for `--dry-run`.
3. Validate the source plist with `/usr/bin/plutil -lint`.
4. Create `~/.codex/image-guardian/app` with mode `700`, install both `.mjs` files with mode `600`, and install `run-guardian.zsh` with mode `700`.
5. Install the plist with mode `644`.
6. Run `launchctl bootout gui/$(id -u) <plist>` while tolerating only the not-loaded case.
7. Run `launchctl bootstrap gui/$(id -u) <plist>` and `launchctl kickstart -k gui/$(id -u)/org.codex-image-guardian.agent`.

Use fixed production defaults with test-only environment overrides. The install and uninstall scripts both accept `CODEX_IMAGE_GUARDIAN_RUNTIME_DIR`, `CODEX_IMAGE_GUARDIAN_LAUNCH_AGENTS_DIR`, and `CODEX_IMAGE_GUARDIAN_LAUNCHCTL`; when unset they resolve to these exact values:

```zsh
runtime_dir="$HOME/.codex/image-guardian"
launch_agents_dir="$HOME/Library/LaunchAgents"
launchctl_bin="/bin/launchctl"
plist_target="$launch_agents_dir/org.codex-image-guardian.agent.plist"
launch_domain="gui/$(/usr/bin/id -u)"
launch_label="org.codex-image-guardian.agent"
```

`scripts/uninstall.zsh` must unload only this label, remove only the installed plist, the two runtime `.mjs` files, and the runtime `run-guardian.zsh`, then print `archive is preserved at $HOME/.codex/image-guardian/archive`. It must not remove the archive, manifest, or status logs.

- [ ] **Step 5: Run syntax, plist, dry-run, and unit tests**

Run:

```bash
/bin/zsh -n scripts/install.zsh scripts/uninstall.zsh
/usr/bin/plutil -lint launchd/org.codex-image-guardian.agent.plist
/bin/zsh scripts/install.zsh --dry-run
/opt/homebrew/opt/node@24/bin/npm test
```

Expected: shell syntax and plist validation succeed, dry-run names only approved paths, and all tests PASS.

- [ ] **Step 6: Commit the installation files**

```bash
git add launchd scripts src/run-guardian.zsh test/installation-files.test.mjs
git commit -m "feat: add launchd installation workflow"
```

### Task 4: Documentation, Installation, and End-to-End Verification

**Files:**
- Create: `README.md`
- Runtime write: `$HOME/.codex/image-guardian/**`
- Runtime write: `$HOME/Library/LaunchAgents/org.codex-image-guardian.agent.plist`
- Temporary verification files: `/tmp/codex-image-guardian-*`

**Interfaces:**
- Consumes: the complete project from Tasks 1–3 and the current local Codex session archive.
- Produces: a loaded LaunchAgent, restored eligible historical images, a verified durable archive, and operator documentation.

- [ ] **Step 1: Document operation and recovery expectations**

Create `README.md` with these commands and meanings:

```bash
# Run all project tests
/opt/homebrew/opt/node@24/bin/npm test

# Preview installation without writes
/bin/zsh scripts/install.zsh --dry-run

# Install or refresh the guardian
/bin/zsh scripts/install.zsh

# Inspect the loaded job
/bin/launchctl print gui/$(/usr/bin/id -u)/org.codex-image-guardian.agent

# Inspect bounded status
/bin/cat $HOME/.codex/image-guardian/last-run.log

# Trigger an immediate scan
/bin/launchctl kickstart -k gui/$(/usr/bin/id -u)/org.codex-image-guardian.agent

# Stop the guardian while retaining the archive
/bin/zsh scripts/uninstall.zsh
```

State that the Codex UI may require switching away from and back to a task, or reopening it, after a file has been reconstructed.

- [ ] **Step 2: Run the complete pre-install verification**

Run:

```bash
/opt/homebrew/opt/node@24/bin/npm test
/bin/zsh -n scripts/install.zsh scripts/uninstall.zsh
/usr/bin/plutil -lint launchd/org.codex-image-guardian.agent.plist
/bin/zsh scripts/install.zsh --dry-run
```

Expected: all commands succeed.

- [ ] **Step 3: Capture read-only session hashes before installation**

Run:

```bash
find $HOME/.codex/sessions $HOME/.codex/archived_sessions -type f -name '*.jsonl' -exec /usr/bin/shasum -a 256 {} + | /usr/bin/sort -k2 > /tmp/codex-image-guardian-session-hashes-before.txt
```

Expected: the file contains one SHA-256 line per current JSONL file.

- [ ] **Step 4: Install and verify the loaded LaunchAgent**

Run:

```bash
/bin/zsh scripts/install.zsh
/bin/launchctl print gui/$(/usr/bin/id -u)/org.codex-image-guardian.agent
/bin/cat $HOME/.codex/image-guardian/last-run.log
```

Expected: `launchctl print` shows the named job, `last exit code = 0` after completion, and `last-run.log` contains `"ok": true` with the actual recovery summary.

- [ ] **Step 5: Verify archive and reconstructed-file hashes**

Read `$HOME/.codex/image-guardian/archive/manifest.json`. For every object in `execution.recreated`, verify that the target file exists and its SHA-256 equals the recorded value. Verify every file in `archive/images` against the hash in its filename. Fail the check on the first mismatch.

Run this verification with a dependency-free Node script passed on standard input so no extra project or `New project` files are created.

Expected: zero missing paths among `execution.recreated` and zero hash mismatches in the archive.

- [ ] **Step 6: Perform the reversible self-healing fault simulation**

Select one existing path from `manifest.json` whose path begins with `/var/folders/` and whose basename begins with `codex-clipboard-`. Before moving it, resolve and print the exact target, confirm it passes both conditions, and record its SHA-256.

Create a dedicated backup directory with `mktemp -d /tmp/codex-image-guardian-fault.XXXXXX`, move only that selected file into it, and trigger:

```bash
/bin/launchctl kickstart -k gui/$(/usr/bin/id -u)/org.codex-image-guardian.agent
```

Poll the exact original path for at most 60 seconds. Confirm it reappears, confirm its SHA-256 matches the pre-move hash, and compare it byte-for-byte with the backup. Only after all three checks pass, remove the duplicate backup directory. If reconstruction fails, restore the original file from the backup before reporting failure.

- [ ] **Step 7: Prove session JSONL files were not modified**

Run:

```bash
find $HOME/.codex/sessions $HOME/.codex/archived_sessions -type f -name '*.jsonl' -exec /usr/bin/shasum -a 256 {} + | /usr/bin/sort -k2 > /tmp/codex-image-guardian-session-hashes-after.txt
/usr/bin/diff -u /tmp/codex-image-guardian-session-hashes-before.txt /tmp/codex-image-guardian-session-hashes-after.txt
```

Expected: no differences. If Codex legitimately creates a new session file during the verification window, compare hashes only for paths present in the before snapshot and require every pre-existing path to remain identical.

- [ ] **Step 8: Commit documentation and record final evidence**

```bash
git add README.md
git commit -m "docs: add image guardian operations guide"
git status --short
git log --oneline --decorate -5
```

Expected: clean worktree and five focused commits including the existing design commit.
