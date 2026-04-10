import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const rootDir = process.cwd();
const pagesDir = path.join(rootDir, "pages-dist");
const stagedPagesDir = path.join(rootDir, ".pages-dist-stage");
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
const projectName = process.env.CLOUDFLARE_PAGES_PROJECT ?? "hii-pages";
const commitHash =
  process.env.CLOUDFLARE_COMMIT_HASH ??
  (await execGit(["rev-parse", "HEAD"]).catch(() => "unknown"));
const commitMessage =
  process.env.CLOUDFLARE_COMMIT_MESSAGE ??
  (await execGit(["log", "-1", "--pretty=%s"]).catch(() => "direct deploy"));

if (!accountId) throw new Error("Missing CLOUDFLARE_ACCOUNT_ID");
if (!apiToken) throw new Error("Missing CLOUDFLARE_API_TOKEN");

const runtimeCompatibilityDate = "2026-04-05";
const runtimeCompatibilityFlags = ["nodejs_compat", "global_fetch_strictly_public"];
const apiBase = "https://api.cloudflare.com/client/v4";

async function execGit(args) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const gitExe = "C:\\Program Files\\Git\\cmd\\git.exe";
  const { stdout } = await execFileAsync(gitExe, args, { cwd: rootDir });
  return stdout.trim();
}

async function removeIfExists(targetPath) {
  await fs.rm(targetPath, { recursive: true, force: true });
}

async function copyDirectory(src, dest) {
  await fs.cp(src, dest, { recursive: true, force: true });
}

async function copyFileIfExists(src, dest) {
  try {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts") {
    return "application/javascript+module";
  }
  if (ext === ".wasm") return "application/wasm";
  if (ext === ".css") return "text/css";
  if (ext === ".json") return "application/json";
  if (ext === ".map") return "application/source-map";
  if (ext === ".txt") return "text/plain";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

function isUploadableAsset(filePath) {
  return !filePath.endsWith(".map");
}

function isWorkerModuleFile(relPath) {
  if (relPath === "_worker.js" || relPath === "worker.js") return true;
  const ext = path.extname(relPath).toLowerCase();
  return ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".wasm";
}

function getWorkerModulePath(relPath) {
  return relPath;
}

async function walk(dir, base = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, base)));
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const rel = toPosix(path.relative(base, full));
    if (!isUploadableAsset(rel)) continue;
    files.push(rel);
  }
  return files;
}

function hashForFile(fileBuffer, relativePath) {
  return crypto
    .createHash("sha256")
    .update(fileBuffer)
    .update("\0")
    .update(path.extname(relativePath).slice(1))
    .digest("hex")
    .slice(0, 32);
}

async function readFileInfo(relPath) {
  const abs = path.join(stagedPagesDir, relPath);
  const buffer = await fs.readFile(abs);
  return {
    relPath,
    abs,
    buffer,
    base64: buffer.toString("base64"),
    sizeInBytes: buffer.length,
    hash: hashForFile(buffer, relPath),
    contentType: getContentType(relPath),
  };
}

async function stageDeployTree() {
  await removeIfExists(stagedPagesDir);
  await copyDirectory(pagesDir, stagedPagesDir);
}

async function apiFetch(endpoint, init = {}) {
  const res = await fetch(`${apiBase}${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok || data?.success === false) {
    throw new Error(
      `Cloudflare API ${res.status} ${res.statusText} for ${endpoint}: ${typeof data === "string" ? data : JSON.stringify(data)}`
    );
  }
  return data?.result ?? data;
}

async function main() {
  console.log(`Staging deploy tree from ${pagesDir}`);
  await stageDeployTree();
  console.log(`Deploying ${projectName} from ${stagedPagesDir}`);
  const relFiles = await walk(stagedPagesDir);
  const fileInfos = await Promise.all(relFiles.map(readFileInfo));

  const uploadToken = await apiFetch(
    `/accounts/${accountId}/pages/projects/${projectName}/upload-token`
  );
  const jwt = uploadToken.jwt;
  if (!jwt) throw new Error("Cloudflare did not return an upload JWT");

  const allHashes = fileInfos.map((f) => f.hash);
  const missingHashes = await apiFetch(`/pages/assets/check-missing`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify({ hashes: allHashes }),
  });

  const missingSet = new Set(missingHashes);
  const missingFiles = fileInfos.filter((f) => missingSet.has(f.hash));
  console.log(`Assets: ${fileInfos.length} total, ${missingFiles.length} missing`);

  const uploadChunkSize = 20;
  for (let i = 0; i < missingFiles.length; i += uploadChunkSize) {
    const chunk = missingFiles.slice(i, i + uploadChunkSize);
    const payload = chunk.map((file) => ({
      key: file.hash,
      value: file.base64,
      metadata: { contentType: file.contentType },
      base64: true,
    }));
    await apiFetch(`/pages/assets/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(payload),
    });
    console.log(
      `Uploaded assets ${Math.min(i + uploadChunkSize, missingFiles.length)}/${missingFiles.length}`
    );
  }

  await apiFetch(`/pages/assets/upsert-hashes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify({ hashes: allHashes }),
  });

  const manifest = Object.fromEntries(
    fileInfos.flatMap((file) => {
      const entries = [
        [file.relPath, file.hash],
        ["/" + file.relPath, file.hash],
      ];
      const flatPrefix = "server-functions/default/.next/";
      if (file.relPath.startsWith(`${flatPrefix}server/`)) {
        const flatPath = file.relPath.slice(flatPrefix.length);
        entries.push([flatPath, file.hash], ["/" + flatPath, file.hash]);
      }
      return entries;
    })
  );

  const workerModuleFiles = fileInfos.filter((file) => {
    const relPath = file.relPath;
    if (
      relPath === "_worker.js" ||
      relPath === "worker.js" ||
      relPath === "server-functions/default/index.mjs" ||
      relPath === "server-functions/default/handler.mjs" ||
      relPath === "server-functions/default/cache.cjs" ||
      relPath === "server-functions/default/composable-cache.cjs"
    ) {
      return true;
    }
    if (
      relPath.startsWith("server-functions/default/.next/server/") ||
      relPath.startsWith("cloudflare/") ||
      relPath.startsWith("middleware/") ||
      relPath.startsWith(".build/")
    ) {
      return isWorkerModuleFile(relPath);
    }
    return false;
  });

  const workerForm = new FormData();
  workerForm.set(
    "metadata",
    JSON.stringify({
      main_module: "_worker.js",
      compatibility_date: runtimeCompatibilityDate,
      compatibility_flags: runtimeCompatibilityFlags,
      bindings: [],
    })
  );
  for (const module of workerModuleFiles) {
    const workerPath = module.relPath;
    workerForm.set(
      workerPath,
      new File([module.buffer], workerPath, { type: getContentType(module.relPath) })
    );
  }
  const workerBundleBlob = await new Response(workerForm).blob();

  const deploymentForm = new FormData();
  deploymentForm.set("manifest", JSON.stringify(manifest));
  deploymentForm.set(
    "_worker.bundle",
    new File([workerBundleBlob], "_worker.bundle", {
      type: "multipart/form-data",
    })
  );
  deploymentForm.set("branch", "main");
  deploymentForm.set("commit_hash", commitHash);
  deploymentForm.set("commit_message", commitMessage);

  const deployment = await apiFetch(
    `/accounts/${accountId}/pages/projects/${projectName}/deployments`,
    {
      method: "POST",
      body: deploymentForm,
    }
  );

  console.log("Deployment created:");
  console.log(JSON.stringify(deployment, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
