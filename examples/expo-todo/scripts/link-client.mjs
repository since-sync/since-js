// Builds the Since client from this repository (two folders up), packs it
// into a tarball and installs the tarball here. Run it with:
//
//   npm run link-client
//
// Why a tarball: Metro (the React Native bundler) does not follow symlinks
// that leave the project folder, and `npm install ../..` makes a symlink.
// A packed copy lives inside node_modules like any published package.
// Run it again after every change to the client. It installs with --no-save,
// so a plain `npm install` removes the client again: run this script after it.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(here, "..", "..");
const vendor = join(here, "vendor");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(cwd, args) {
  console.log(`$ (in ${cwd}) npm ${args.join(" ")}`);
  execFileSync(npm, args, { cwd, stdio: "inherit" });
}

if (!existsSync(join(root, "node_modules", "typescript"))) run(root, ["ci"]);
run(root, ["run", "build"]);

rmSync(vendor, { recursive: true, force: true });
mkdirSync(vendor);
run(root, ["pack", "--pack-destination", vendor]);
const tgz = readdirSync(vendor).find((f) => f.endsWith(".tgz"));
if (!tgz) throw new Error("npm pack made no tarball");
renameSync(join(vendor, tgz), join(vendor, "since-client.tgz"));

run(here, ["install", "--no-save", "--install-links", "./vendor/since-client.tgz"]);
console.log("\nThe client is installed in node_modules/@since-sync/client. Start the app with: npm start");
