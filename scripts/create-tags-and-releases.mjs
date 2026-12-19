#!/usr/bin/env node

// Single-package port of zautke/abmex-design-system scripts/create-tags-and-releases.mjs.
// Creates the tag (<name>@<version>) and GitHub release for the version recorded in
// pnpm-publish-summary.json (written by the publish step). No-ops when nothing was
// published. Requires GITHUB_REPOSITORY and an authenticated gh CLI.
// Keep in sync with the design-system original when changing behavior.

import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = process.cwd();

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && options.check !== false) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(" ")}`);
  }
  return result;
}

function usage() {
  console.log(`Usage: create-tags-and-releases.mjs [--dry-run]

Create the git tag (<name>@<version>) and GitHub release for the package in
pnpm-publish-summary.json. No-ops when the summary is missing or empty.
Requires GITHUB_REPOSITORY (owner/repo) and an authenticated gh CLI.`);
}

const dryRun = process.argv.slice(2).includes("--dry-run");
if (process.argv.slice(2).some((a) => a === "-h" || a === "--help")) {
  usage();
  process.exit(0);
}

const summaryPath = path.join(repoRoot, "pnpm-publish-summary.json");
if (!existsSync(summaryPath)) {
  console.log("No pnpm-publish-summary.json found. Skipping tags/releases.");
  process.exit(0);
}
const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
const published = Array.isArray(summary.publishedPackages) ? summary.publishedPackages : [];
if (published.length === 0) {
  console.log("No packages were published. Skipping tags/releases.");
  process.exit(0);
}

const repo = process.env.GITHUB_REPOSITORY;
if (!repo) throw new Error("GITHUB_REPOSITORY is required (owner/repo).");

const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const pkgInfo = { name: pkg.name, version: pkg.version, dir: ".", changelogPath: path.join(repoRoot, "CHANGELOG.md") };

function remoteTagExists(tag) {
  const r = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { capture: true, check: false });
  return (r.stdout || "").trim().length > 0;
}
function localTagExists(tag) {
  const r = run("git", ["tag", "-l", tag], { capture: true, check: false });
  return (r.stdout || "").trim() === tag;
}
function githubReleaseExists(repoSlug, tag) {
  const r = run("gh", ["release", "view", tag, "--repo", repoSlug], { capture: true, check: false });
  return r.status === 0;
}
function escapeRegExp(value) {
  const special = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);
  return [...value].map((c) => (special.has(c) ? "\\" + c : c)).join("");
}
function extractChangelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const versionPattern = new RegExp(`^##\\s+\\[?${escapeRegExp(version)}\\]?\\b`, "i");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (versionPattern.test(lines[i])) { start = i; break; }
  }
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join("\n").trim();
}

const repoUrl = `https://github.com/${repo}`;
const refForLinks = process.env.GITHUB_SHA || "HEAD";

for (const entry of published) {
  const { name, version } = entry;
  if (!name || !version) continue;
  if (name !== pkgInfo.name) {
    console.log(`Skipping ${name}@${version}: not this repo's package (${pkgInfo.name}).`);
    continue;
  }
  const tag = `${name}@${version}`;
  console.log(`Processing ${tag}`);

  if (!remoteTagExists(tag)) {
    if (!localTagExists(tag)) {
      if (!dryRun) run("git", ["tag", tag, process.env.GITHUB_SHA || "HEAD"]);
    }
    if (!dryRun) run("git", ["push", "origin", `refs/tags/${tag}`]);
    else console.log(`[dry-run] Would push tag ${tag}`);
  } else {
    console.log(`Tag already exists: ${tag}`);
  }

  if (githubReleaseExists(repo, tag)) {
    console.log(`GitHub release already exists: ${tag}`);
    continue;
  }

  let changelogSection = "";
  if (existsSync(pkgInfo.changelogPath)) {
    changelogSection = extractChangelogSection(readFileSync(pkgInfo.changelogPath, "utf8"), version);
  }

  const notes = [
    `# ${name}@${version}`,
    "",
    `- Package: \`${name}\``,
    `- Version: \`${version}\``,
    `- npm: https://www.npmjs.com/package/${name}/v/${version}`,
    `- Changelog: ${repoUrl}/blob/${refForLinks}/CHANGELOG.md`,
    "",
    "## Changelog",
    "",
    changelogSection || "No matching changelog section found for this version.",
  ].join("\n");
  const notesFile = path.join(os.tmpdir(), `release-notes-${Buffer.from(tag).toString("hex")}.md`);
  writeFileSync(notesFile, notes, "utf8");

  try {
    if (!dryRun) {
      run("gh", ["release", "create", tag, "--repo", repo, "--verify-tag", "--title", tag, "--notes-file", notesFile]);
    } else {
      console.log(`[dry-run] Would create GitHub release ${tag}`);
    }
  } finally {
    if (existsSync(notesFile)) unlinkSync(notesFile);
  }
}
