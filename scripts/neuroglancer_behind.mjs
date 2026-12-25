// How far the Neuroglancer the app is built against is behind Google's, and
// what a merge would clash in.  Run once a month: a month's changes merge in
// an hour, half a year's do not (docs/dev/neuroglancer-update.md).
//
//   node scripts/neuroglancer_behind.mjs
//
// It fetches into the checkout beside this one, under refs/behind/, and
// changes no branch and no file there.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCES = [
  { name: "Google's Neuroglancer", url: "https://github.com/google/neuroglancer", branch: "master" },
  { name: "The Allen Institute's bending branch", url: "https://github.com/AllenInstitute/neuroglancer", branch: "warpfield-transform" },
];

const root = fileURLToPath(new URL("..", import.meta.url));
const linked = join(root, "node_modules/neuroglancer");
const checkout = existsSync(linked) ? realpathSync(linked) : resolve(root, "../neuroglancer");
const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).trim();

console.log(`Ours: ${git("log", "-1", "--format=%h, %ad", "--date=short", "HEAD")} (${checkout})`);
let clashes = 0;
for (const [i, { name, url, branch }] of SOURCES.entries()) {
  const ref = `refs/behind/${i}`;
  try {
    git("fetch", "--quiet", "--no-tags", url, `+${branch}:${ref}`);
  } catch (e) {
    console.log(`\n${name}: could not be fetched (${String(e.stderr ?? e.message).trim().split("\n").at(-1)})`);
    process.exitCode = 1;
    continue;
  }
  const behind = Number(git("rev-list", "--count", `HEAD..${ref}`));
  console.log(`\n${name}: ${behind === 0 ? "nothing new" : `${behind} commits we do not have, the last of ${git("log", "-1", "--format=%ad", "--date=short", ref)}`}`);
  if (behind === 0) continue;
  for (const line of git("log", "--first-parent", "--format=  %ad %s", "--date=short", "-n", "30", `HEAD..${ref}`).split("\n")) console.log(line.slice(0, 120));
  // The form of merge-tree that every git has (--write-tree came in 2.38): each file in turn, with what a merge makes of it.
  const files = [];
  for (const part of git("merge-tree", git("merge-base", "HEAD", ref), "HEAD", ref).split(/^(?=[a-z][a-z ]+$)/m)) {
    const path = /^ {2}(?:our|their|result) +\d+ [0-9a-f]+ (.+)$/m.exec(part)?.[1];
    if (path !== undefined && /^\+<<<<<<< /m.test(part)) files.push(path);
  }
  clashes += files.length;
  console.log(files.length === 0 ? "  It would merge without a clash." : `  It would clash in: ${files.join(", ")}`);
}
if (clashes > 0) process.exitCode = 1;
