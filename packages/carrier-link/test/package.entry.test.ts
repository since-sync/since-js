// The main entry must be safe for a React Native bundle: nothing reachable from
// it may import a Node module. This reads the compiled files and follows every
// import, export-from and dynamic import that points at another file in the package.

import { test } from "node:test";
import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const compiledSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

function isNodeModule(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  const name = specifier.split("/")[0] as string;
  return builtinModules.includes(name);
}

/** Every file reachable from `entry`, and every non-relative module they import, with who imports it. */
function graph(entry: string): { files: Set<string>; outside: Map<string, string[]> } {
  const files = new Set<string>();
  const outside = new Map<string, string[]>();
  const todo = [entry];
  while (todo.length > 0) {
    const file = todo.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(SPECIFIER)) {
      const specifier = match[1] as string;
      if (specifier.startsWith(".")) {
        todo.push(resolve(dirname(file), specifier));
      } else {
        const from = outside.get(specifier) ?? [];
        from.push(file.slice(compiledSrc.length + 1));
        outside.set(specifier, from);
      }
    }
  }
  return { files, outside };
}

test("package: no node: module is reachable from the main entry", () => {
  const { files, outside } = graph(resolve(compiledSrc, "index.js"));
  assert.ok(files.size > 10, "the walk found the package's files");
  const bad = [...outside].filter(([specifier]) => isNodeModule(specifier));
  assert.deepEqual(
    bad.map(([specifier, from]) => `${specifier} (imported by ${from.join(", ")})`),
    [],
    "the main entry reaches a Node module",
  );
  // The main entry needs nothing from outside the package at all.
  assert.deepEqual([...outside.keys()], []);
});

test("package: the walk does see Node modules from the node entry (so the check above can fail)", () => {
  const { outside } = graph(resolve(compiledSrc, "node.js"));
  const found = [...outside.keys()].filter(isNodeModule).sort();
  for (const expected of ["node:crypto", "node:dgram", "node:net"]) {
    assert.ok(found.includes(expected), `${expected} should be reachable from the node entry, found ${found.join(", ")}`);
  }
});

test("package: the main entry exports the public names and none of the node-only ones", async () => {
  const main = (await import("../src/index.js")) as Record<string, unknown>;
  const node = (await import("../src/node.js")) as Record<string, unknown>;
  for (const name of ["LinkManager", "StreamLink", "BleLink", "matchTag", "newAdvert", "encodeAdvert", "decodeAdvert", "peerHex"]) {
    assert.equal(typeof main[name], "function", `${name} is in the main entry`);
  }
  for (const name of ["NodeTcpTransport", "UdpBeaconDiscovery", "nodeSha256", "MemoryLink", "MemoryHub", "linkTestKit"]) {
    assert.equal(name in main, false, `${name} must not be in the main entry`);
    assert.equal(typeof node[name], "function", `${name} is in the node entry`);
  }
  for (const name of Object.keys(main)) assert.ok(name in node, `${name} is also available from the node entry`);
});
