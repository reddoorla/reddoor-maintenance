// `pnpm install` runs this (package.json "prepare"): point git at .githooks so
// the pre-commit leak guard runs (reddoor-workspace P1-148). It never replaces
// a core.hooksPath someone set on purpose, and it is silent outside a checkout
// (a packed tarball, a CI install without .git).
import { execFileSync } from "node:child_process";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

try {
  git("rev-parse", "--git-dir");
} catch {
  process.exit(0);
}
let current = "";
try {
  current = git("config", "--get", "core.hooksPath");
} catch {
  // unset
}
if (current === "") {
  git("config", "core.hooksPath", ".githooks");
} else if (current !== ".githooks") {
  console.error(
    `install-git-hooks: core.hooksPath is ${current}, so the .githooks pre-commit leak guard is not installed`,
  );
}
