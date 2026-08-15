import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const DATA_URL_PATTERN = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=\s]+)$/;
const IMAGE_TAG_PATTERN = /<image\b[^>]*\bpath="([^"]+)">/g;
const DEFAULT_TEMPORARY_ROOTS = ["/var/folders"];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function extensionForMimeType(mimeType) {
  const subtype = mimeType.slice("image/".length).toLowerCase();
  const knownExtensions = {
    "svg+xml": "svg",
    avif: "avif",
    bmp: "bmp",
    gif: "gif",
    heic: "heic",
    heif: "heif",
    jpeg: "jpg",
    png: "png",
    tiff: "tif",
    webp: "webp",
  };
  return knownExtensions[subtype] ?? subtype.replace(/[^a-z0-9]/g, "");
}

function decodeImageDataUrl(imageUrl) {
  if (typeof imageUrl !== "string") {
    return { error: "image_url 不是字符串" };
  }
  const match = DATA_URL_PATTERN.exec(imageUrl);
  if (!match) {
    return { error: "图片数据 URL 不受支持或格式错误" };
  }

  const [, mimeType, rawBase64] = match;
  const normalizedBase64 = rawBase64.replace(/\s/g, "");
  const bytes = Buffer.from(normalizedBase64, "base64");
  if (bytes.length === 0) {
    return { error: "解码后的图片为空" };
  }
  const canonicalInput = normalizedBase64.replace(/=+$/g, "");
  const canonicalDecoded = bytes.toString("base64").replace(/=+$/g, "");
  if (canonicalInput !== canonicalDecoded) {
    return { error: "图片 base64 严格校验失败" };
  }

  const extension = extensionForMimeType(mimeType);
  if (!extension) {
    return { error: `不支持的图片 MIME 类型：${mimeType}` };
  }
  return { bytes, extension, mimeType, sha256: sha256(bytes) };
}

function extractImagePaths(text) {
  if (typeof text !== "string") {
    return [];
  }
  return [...text.matchAll(IMAGE_TAG_PATTERN)].map((match) => match[1]);
}

function publicImageRecord(image) {
  return {
    extension: image.extension,
    mimeType: image.mimeType,
    originalPath: image.originalPath ?? null,
    sha256: image.sha256,
    sizeBytes: image.bytes.length,
    sourceRefs: image.sourceRefs,
  };
}

export async function scanSessionFiles(sessionFiles) {
  const candidates = [];
  const malformedRecords = [];
  const unmatched = [];
  const unpairedImages = [];
  let embeddedImageCount = 0;

  for (const sessionPath of sessionFiles) {
    if (!isAbsoluteNormalized(sessionPath)) {
      throw new Error(`会话文件必须是绝对且规范化的路径：${sessionPath}`);
    }
    const pathStat = await lstat(sessionPath);
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
      throw new Error(`会话文件不是普通文件或属于符号链接：${sessionPath}`);
    }
    const sessionHandle = await open(
      sessionPath,
      fsConstants.O_NOFOLLOW | fsConstants.O_RDONLY,
    );
    const openedStat = await sessionHandle.stat();
    const confirmedPathStat = await lstat(sessionPath);
    if (
      confirmedPathStat.isSymbolicLink()
      || confirmedPathStat.dev !== openedStat.dev
      || confirmedPathStat.ino !== openedStat.ino
    ) {
      await sessionHandle.close();
      throw new Error(`会话文件在打开期间发生变化：${sessionPath}`);
    }
    const lines = readline.createInterface({
      input: sessionHandle.createReadStream({ encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    let lineNumber = 0;
    for await (const line of lines) {
      lineNumber += 1;
      if (!line.trim()) {
        continue;
      }

      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        malformedRecords.push({
          line: lineNumber,
          reason: `JSON 无效：${error.message}`,
          sessionPath,
        });
        continue;
      }
      if (
        record?.type !== "response_item"
        || record?.payload?.type !== "message"
        || record?.payload?.role !== "user"
        || !Array.isArray(record?.payload?.content)
      ) {
        continue;
      }

      const pendingPaths = [];
      let imageIndex = 0;
      for (const contentItem of record.payload.content) {
        if (contentItem?.type === "input_text") {
          pendingPaths.push(...extractImagePaths(contentItem.text));
          continue;
        }
        if (contentItem?.type !== "input_image") {
          continue;
        }

        embeddedImageCount += 1;
        imageIndex += 1;
        const sourceRef = {
          imageIndex,
          line: lineNumber,
          sessionPath,
          timestamp: record.timestamp ?? null,
        };
        const originalPath = pendingPaths.shift() ?? null;
        const decoded = decodeImageDataUrl(contentItem.image_url);
        if (decoded.error) {
          unmatched.push({ originalPath, reason: decoded.error, sourceRef });
          continue;
        }

        const image = { ...decoded, originalPath, sourceRefs: [sourceRef] };
        if (originalPath) {
          candidates.push(image);
        } else {
          unpairedImages.push(image);
          unmatched.push({
            originalPath: null,
            reason: "同一条用户消息中没有位于图片之前的路径标记",
            sha256: image.sha256,
            sourceRef,
          });
        }
      }
    }
  }

  return { candidates, embeddedImageCount, malformedRecords, unmatched, unpairedImages };
}

export function buildRecoveryPlan(candidates, unpairedImages = []) {
  const groups = new Map();
  for (const candidate of candidates) {
    const group = groups.get(candidate.originalPath) ?? [];
    group.push(candidate);
    groups.set(candidate.originalPath, group);
  }

  const conflicts = [];
  const recoverable = [];
  for (const [originalPath, group] of groups) {
    const hashes = new Set(group.map((item) => item.sha256));
    if (hashes.size > 1) {
      conflicts.push({
        originalPath,
        sha256Values: [...hashes].sort(),
        sourceRefs: group.flatMap((item) => item.sourceRefs),
      });
      continue;
    }
    const first = group[0];
    recoverable.push({ ...first, sourceRefs: group.flatMap((item) => item.sourceRefs) });
  }

  const exportableByHash = new Map();
  for (const image of [...candidates, ...unpairedImages]) {
    const prior = exportableByHash.get(image.sha256);
    if (prior) {
      prior.sourceRefs.push(...image.sourceRefs);
      if (image.originalPath && !prior.originalPaths.includes(image.originalPath)) {
        prior.originalPaths.push(image.originalPath);
      }
      continue;
    }
    exportableByHash.set(image.sha256, {
      ...image,
      originalPaths: image.originalPath ? [image.originalPath] : [],
      sourceRefs: [...image.sourceRefs],
    });
  }

  return { conflicts, exportable: [...exportableByHash.values()], recoverable };
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPathWithin(targetPath, rootPath) {
  return targetPath === rootPath || targetPath.startsWith(`${rootPath}${path.sep}`);
}

const ALLOWED_SYSTEM_SYMLINKS = new Map([
  ["/tmp", "/private/tmp"],
  ["/var", "/private/var"],
]);

function isAbsoluteNormalized(targetPath) {
  return path.isAbsolute(targetPath) && path.normalize(targetPath) === targetPath;
}

export async function ensureDirectoryWithoutSymlinks(targetDirectory, createMissing = true) {
  if (!isAbsoluteNormalized(targetDirectory)) {
    throw new Error(`目录路径必须是绝对且规范化的路径：${targetDirectory}`);
  }

  const parsed = path.parse(targetDirectory);
  const segments = targetDirectory.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let currentPath = parsed.root;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    let currentStat;
    try {
      currentStat = await lstat(currentPath);
    } catch (error) {
      if (error?.code !== "ENOENT" || !createMissing) {
        throw error;
      }
      try {
        await mkdir(currentPath, { mode: 0o700 });
      } catch (mkdirError) {
        if (mkdirError?.code !== "EEXIST") {
          throw mkdirError;
        }
      }
      currentStat = await lstat(currentPath);
    }

    if (currentStat.isSymbolicLink()) {
      const permittedTarget = ALLOWED_SYSTEM_SYMLINKS.get(currentPath);
      const physicalTarget = await realpath(currentPath);
      if (!permittedTarget || physicalTarget !== permittedTarget) {
        throw new Error(`目录链包含不允许的符号链接：${currentPath}`);
      }
      continue;
    }
    if (!currentStat.isDirectory()) {
      throw new Error(`目录链包含非目录对象：${currentPath}`);
    }
  }
}

async function hasSafePhysicalParent(originalPath, allowedRoot) {
  const resolvedRoot = path.resolve(allowedRoot);
  const resolvedPath = path.resolve(originalPath);
  if (!isPathWithin(resolvedPath, resolvedRoot)) {
    return false;
  }

  let physicalRoot;
  try {
    const rootStat = await lstat(resolvedRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return false;
    }
    physicalRoot = await realpath(resolvedRoot);
  } catch {
    return false;
  }

  const parentSegments = path.relative(resolvedRoot, path.dirname(resolvedPath)).split(path.sep);
  let currentPath = resolvedRoot;
  for (const segment of parentSegments) {
    if (!segment) {
      continue;
    }
    currentPath = path.join(currentPath, segment);
    let currentStat;
    try {
      currentStat = await lstat(currentPath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        break;
      }
      return false;
    }
    if (!currentStat.isDirectory() || currentStat.isSymbolicLink()) {
      return false;
    }
    try {
      if (!isPathWithin(await realpath(currentPath), physicalRoot)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function isEligibleTemporaryPath(originalPath, allowedTemporaryRoots) {
  if (!isAbsoluteNormalized(originalPath)) {
    return false;
  }
  const resolvedPath = originalPath;
  if (!path.basename(resolvedPath).startsWith("codex-clipboard-")) {
    return false;
  }
  for (const root of allowedTemporaryRoots) {
    if (await hasSafePhysicalParent(resolvedPath, root)) {
      return true;
    }
  }
  return false;
}

async function verifyDigest(targetPath, expectedDigest) {
  const actualDigest = sha256(await readFile(targetPath));
  if (actualDigest !== expectedDigest) {
    throw new Error(`文件摘要不一致：${targetPath}；预期 ${expectedDigest}，实际 ${actualDigest}`);
  }
}

async function removeCreatedFileIfUnchanged(targetPath, createdStat) {
  try {
    const currentStat = await lstat(targetPath);
    if (
      !currentStat.isSymbolicLink()
      && currentStat.dev === createdStat.dev
      && currentStat.ino === createdStat.ino
    ) {
      await unlink(targetPath);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

async function writeExclusiveOrVerify(
  targetPath,
  bytes,
  expectedDigest,
  validateBeforeWrite = async () => true,
) {
  let handle;
  let createdStat;
  try {
    handle = await open(
      targetPath,
      fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | fsConstants.O_NOFOLLOW
        | fsConstants.O_WRONLY,
      0o600,
    );
    createdStat = await handle.stat();
    const pathStat = await lstat(targetPath);
    if (
      pathStat.isSymbolicLink()
      || pathStat.dev !== createdStat.dev
      || pathStat.ino !== createdStat.ino
      || !await validateBeforeWrite()
    ) {
      throw new Error(`写入前路径安全校验失败：${targetPath}`);
    }
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await verifyDigest(targetPath, expectedDigest);
    return "created";
  } catch (error) {
    if (handle) {
      await handle.close();
    }
    if (createdStat) {
      await removeCreatedFileIfUnchanged(targetPath, createdStat);
    }
    if (error?.code !== "EEXIST") {
      throw error;
    }
    await verifyDigest(targetPath, expectedDigest);
    return "verified-existing";
  }
}

export async function executeRecovery(plan, options) {
  const {
    allowedTemporaryRoots = DEFAULT_TEMPORARY_ROOTS,
    dryRun = false,
    outputDir,
    recreateMissingPaths = false,
  } = options;
  if (!outputDir) {
    throw new Error("必须提供 outputDir");
  }
  if (!isAbsoluteNormalized(outputDir)) {
    throw new Error(`outputDir 必须是绝对且规范化的路径：${outputDir}`);
  }

  const durable = [];
  const existingMismatched = [];
  const existingVerified = [];
  const ineligible = [];
  const recreated = [];
  const wouldRecreate = [];

  const archiveImagesDirectory = path.join(outputDir, "images");
  if (!dryRun) {
    await ensureDirectoryWithoutSymlinks(archiveImagesDirectory);
  }
  for (const image of plan.exportable) {
    const archivePath = path.join(archiveImagesDirectory, `${image.sha256}.${image.extension}`);
    const status = dryRun
      ? (await pathExists(archivePath) ? "would-verify" : "would-create")
      : await writeExclusiveOrVerify(
        archivePath,
        image.bytes,
        image.sha256,
        async () => {
          await ensureDirectoryWithoutSymlinks(archiveImagesDirectory, false);
          return true;
        },
      );
    durable.push({ path: archivePath, sha256: image.sha256, status });
  }

  for (const image of plan.recoverable) {
    if (!await isEligibleTemporaryPath(image.originalPath, allowedTemporaryRoots)) {
      ineligible.push({
        originalPath: image.originalPath,
        reason: "路径不在允许的 Codex 剪贴板临时文件范围内",
        sha256: image.sha256,
      });
      continue;
    }
    if (await pathExists(image.originalPath)) {
      const existingStat = await lstat(image.originalPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        ineligible.push({
          originalPath: image.originalPath,
          reason: "已有路径不是普通文件",
          sha256: image.sha256,
        });
        continue;
      }
      const actualSha256 = sha256(await readFile(image.originalPath));
      if (actualSha256 === image.sha256) {
        existingVerified.push({ originalPath: image.originalPath, sha256: image.sha256 });
      } else {
        existingMismatched.push({ actualSha256, expectedSha256: image.sha256, originalPath: image.originalPath });
      }
      continue;
    }
    if (!recreateMissingPaths || dryRun) {
      wouldRecreate.push({ originalPath: image.originalPath, sha256: image.sha256 });
      continue;
    }

    await ensureDirectoryWithoutSymlinks(path.dirname(image.originalPath));
    if (!await isEligibleTemporaryPath(image.originalPath, allowedTemporaryRoots)) {
      ineligible.push({
        originalPath: image.originalPath,
        reason: "重建前路径变得不安全",
        sha256: image.sha256,
      });
      continue;
    }
    const status = await writeExclusiveOrVerify(
      image.originalPath,
      image.bytes,
      image.sha256,
      () => isEligibleTemporaryPath(image.originalPath, allowedTemporaryRoots),
    );
    recreated.push({ originalPath: image.originalPath, sha256: image.sha256, status });
  }

  return {
    durable,
    existingMismatched,
    existingVerified,
    ineligible,
    recreated,
    wouldRecreate,
  };
}

export async function collectJsonlFiles(inputs) {
  const files = [];
  const visitedDirectories = new Set();

  async function visit(targetPath, physicalRoot, optionalRoot) {
    let targetStat;
    try {
      targetStat = await lstat(targetPath);
    } catch (error) {
      if (optionalRoot && error?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (targetStat.isSymbolicLink()) {
      if (optionalRoot) {
        throw new Error(`会话根目录不能是符号链接：${targetPath}`);
      }
      return;
    }

    const physicalTarget = await realpath(targetPath);
    if (!isPathWithin(physicalTarget, physicalRoot)) {
      return;
    }
    if (targetStat.isFile()) {
      if (targetPath.endsWith(".jsonl")) {
        files.push(targetPath);
      }
      return;
    }
    if (!targetStat.isDirectory()) {
      return;
    }
    const directoryKey = `${targetStat.dev}:${targetStat.ino}`;
    if (visitedDirectories.has(directoryKey)) {
      return;
    }
    visitedDirectories.add(directoryKey);
    const directory = await opendir(targetPath);
    for await (const entry of directory) {
      await visit(path.join(targetPath, entry.name), physicalRoot, false);
    }
  }
  for (const input of inputs) {
    if (!isAbsoluteNormalized(input)) {
      throw new Error(`会话输入必须是绝对且规范化的路径：${input}`);
    }
    let physicalRoot;
    try {
      physicalRoot = await realpath(input);
    } catch (error) {
      if (error?.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    await visit(input, physicalRoot, true);
  }
  return [...new Set(files)].sort();
}

export function buildSummary(sessionFiles, scan, plan, execution) {
  return {
    conflicts: plan.conflicts.length,
    durableImages: plan.exportable.length,
    embeddedImages: scan.embeddedImageCount,
    existingMismatchedPaths: execution.existingMismatched.length,
    existingVerifiedPaths: execution.existingVerified.length,
    ineligibleMissingPaths: execution.ineligible.length,
    malformedRecords: scan.malformedRecords.length,
    matchedPathRecords: scan.candidates.length,
    recoverableUniquePaths: plan.recoverable.length,
    recreatedPaths: execution.recreated.length,
    scannedSessionFiles: sessionFiles.length,
    unmatchedImages: scan.unmatched.length,
    wouldRecreatePaths: execution.wouldRecreate.length,
  };
}

function manifestEntry(image, outputDir) {
  return {
    ...publicImageRecord(image),
    durablePath: path.join(outputDir, "images", `${image.sha256}.${image.extension}`),
  };
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

export async function atomicReplaceFile(targetPath, content) {
  const parentDirectory = path.dirname(targetPath);
  await ensureDirectoryWithoutSymlinks(parentDirectory);
  const temporaryPath = path.join(
    parentDirectory,
    `.${path.basename(targetPath)}.tmp-${randomUUID()}`,
  );
  const bytes = Buffer.from(content, "utf8");
  try {
    await writeExclusiveOrVerify(
      temporaryPath,
      bytes,
      sha256(bytes),
      async () => {
        await ensureDirectoryWithoutSymlinks(parentDirectory, false);
        return true;
      },
    );
    await rename(temporaryPath, targetPath);
  } catch (error) {
    try {
      await unlink(temporaryPath);
    } catch (unlinkError) {
      if (unlinkError?.code !== "ENOENT") {
        throw unlinkError;
      }
    }
    throw error;
  }
}

export async function writeReports(outputDir, dryRun, summary, scan, plan, execution) {
  await ensureDirectoryWithoutSymlinks(outputDir);
  const report = dryRun
    ? {
      conflicts: plan.conflicts,
      generatedAt: new Date().toISOString(),
      ineligible: execution.ineligible,
      malformedRecords: scan.malformedRecords,
      summary,
      unmatched: scan.unmatched,
    }
    : {
      conflicts: plan.conflicts,
      execution,
      generatedAt: new Date().toISOString(),
      images: plan.exportable.map((image) => manifestEntry(image, outputDir)),
      malformedRecords: scan.malformedRecords,
      recoverablePaths: plan.recoverable.map((image) => manifestEntry(image, outputDir)),
      summary,
      unmatched: scan.unmatched,
  };
  const filename = dryRun ? "dry-run-summary.json" : "manifest.json";
  await atomicReplaceFile(
    path.join(outputDir, filename),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  if (!dryRun) {
    const header = [
      "original_path",
      "durable_path",
      "sha256",
      "mime_type",
      "size_bytes",
      "source_count",
    ];
    const rows = plan.recoverable.map((image) => [
      image.originalPath,
      path.join(outputDir, "images", `${image.sha256}.${image.extension}`),
      image.sha256,
      image.mimeType,
      image.bytes.length,
      image.sourceRefs.length,
    ]);
    await atomicReplaceFile(
      path.join(outputDir, "manifest.csv"),
      `${[header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n")}\n`,
    );
  }
}

export async function runRecovery(inputs, options) {
  const sessionFiles = await collectJsonlFiles(inputs);
  const scan = await scanSessionFiles(sessionFiles);
  const plan = buildRecoveryPlan(scan.candidates, scan.unpairedImages);
  const execution = await executeRecovery(plan, options);
  const summary = buildSummary(sessionFiles, scan, plan, execution);
  await writeReports(options.outputDir, options.dryRun, summary, scan, plan, execution);
  return { execution, plan, scan, sessionFiles, summary };
}

function parseCliArgs(argv) {
  const inputs = [];
  let dryRun = false;
  let outputDir = null;
  let recreateMissingPaths = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--output") {
      outputDir = argv[index + 1];
      index += 1;
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--recreate-missing") {
      recreateMissingPaths = true;
    } else {
      inputs.push(argument);
    }
  }
  if (!outputDir || inputs.length === 0) {
    throw new Error("用法：recover-images.mjs --output DIR [--dry-run] [--recreate-missing] SESSION_ROOT...");
  }
  return { dryRun, inputs, outputDir: path.resolve(outputDir), recreateMissingPaths };
}

async function runCli() {
  const options = parseCliArgs(process.argv.slice(2));
  const result = await runRecovery(options.inputs, options);
  process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
}

const currentModulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentModulePath) {
  runCli().catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
}
