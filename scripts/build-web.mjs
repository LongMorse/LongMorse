import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLEAN_TARGETS = [
  "web/dist/js",
  "web/dist/admin",
  "web/dist/icons",
  "web/dist/help",
  "web/dist/index.html",
  "web/dist/styles.css",
  "web/dist/manifest.webmanifest",
  "web/dist/favicon.ico",
  "web/dist/sw.js",
];

const SHELL_CACHE_PATTERN = /^const SHELL_CACHE = "longmorse-shell-[^"]+";$/m;

export function sanitizeShellVersion(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "dev";
}

function defaultExecGit() {
  return execFileSync("git", ["describe", "--tags", "--always", "--dirty"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export function resolveShellVersion({
  envVersion = process.env.LONGMORSE_VERSION,
  execGit = defaultExecGit,
} = {}) {
  if (typeof envVersion === "string" && envVersion.trim() !== "") {
    return sanitizeShellVersion(envVersion);
  }
  try {
    const described = execGit();
    if (typeof described === "string" && described.trim() !== "") {
      return sanitizeShellVersion(described);
    }
  } catch {
    // No .git directory or git unavailable (e.g., plain source tarball).
  }
  return "dev";
}

export function stampServiceWorker(swSource, version) {
  if (!SHELL_CACHE_PATTERN.test(swSource)) {
    throw new Error("web/sw.js is missing const SHELL_CACHE placeholder");
  }
  const safeVersion = sanitizeShellVersion(version);
  return swSource.replace(
    SHELL_CACHE_PATTERN,
    `const SHELL_CACHE = "longmorse-shell-${safeVersion}";`,
  );
}

function cleanDist() {
  for (const target of CLEAN_TARGETS) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function copyAndStampDist() {
  fs.mkdirSync("web/dist/admin", { recursive: true });
  for (const file of [
    "index.html",
    "styles.css",
    "manifest.webmanifest",
    "favicon.ico",
  ]) {
    const src = path.join("web", file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join("web/dist", file));
    }
  }
  const swSource = fs.readFileSync(path.join("web", "sw.js"), "utf8");
  const stampedSw = stampServiceWorker(swSource, resolveShellVersion());
  fs.writeFileSync(path.join("web/dist", "sw.js"), stampedSw, "utf8");

  for (const file of ["index.html", "admin.css"]) {
    const src = path.join("web/admin", file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join("web/dist/admin", file));
    }
  }
  if (fs.existsSync("web/icons")) {
    fs.cpSync("web/icons", "web/dist/icons", { recursive: true });
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const mode = process.argv[2];
  if (mode === "--clean") {
    cleanDist();
  } else if (mode === "--copy") {
    copyAndStampDist();
  } else {
    throw new Error(`Unknown mode ${JSON.stringify(mode)}; expected --clean or --copy`);
  }
}
