import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32" && (cmd === "npm" || cmd === "npx"),
    ...opts,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function gitOutput(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function bumpJsonVersion(relPath, version) {
  const full = path.join(repoRoot, relPath);
  const content = readFileSync(full, "utf8");
  const updated = content.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`);
  if (updated === content) {
    throw new Error(`Could not update version in ${relPath}`);
  }
  writeFileSync(full, updated, "utf8");
}

function main() {
  const args = process.argv.slice(2);
  const version = args.find((a) => !a.startsWith("-"));
  const shouldPush = args.includes("--push");
  const skipChecks = args.includes("--skip-checks");

  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    console.error("Usage: node scripts/release.mjs <major.minor.patch> [--push] [--skip-checks]");
    process.exit(2);
  }

  const tag = `v${version}`;
  const existingTags = gitOutput(["tag", "-l", tag]);
  if (existingTags) {
    console.error(`Tag ${tag} already exists.`);
    process.exit(1);
  }

  if (!skipChecks) {
    console.log("[release] Running workspace checks...");
    run("npm", ["run", "check"]);
    run("npm", ["run", "build"]);
  }

  console.log(`[release] Bumping version to ${version}...`);
  bumpJsonVersion("app/package.json", version);
  bumpJsonVersion("desktop/package.json", version);
  run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]);

  run("git", ["add", "app/package.json", "desktop/package.json", "package-lock.json"]);
  run("git", ["commit", "-m", `Bump version to ${version}`]);
  run("git", ["tag", "-a", tag, "-m", `Release ${tag}`]);

  console.log(`[release] Created commit and tag ${tag}.`);
  if (shouldPush) {
    console.log(`[release] Pushing main and ${tag} to origin...`);
    run("git", ["push", "origin", "main", tag]);
    console.log("[release] Pushed! GitHub Actions (.github/workflows/build.yml) will build and publish the Release.");
  } else {
    console.log(`[release] Next step: git push origin main ${tag}`);
  }
}

main();
