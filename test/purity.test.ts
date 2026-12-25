/**
 * Purity enforcement: only extensions/index.ts and src/register.ts may
 * import pi packages. Every other src/ module must stay pi-free so the
 * logic is unit-testable without pi (see AGENTS.md).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const PI_IMPORT = /(?:from\s+["']@earendil-works\/|import\s*\(\s*["']@earendil-works\/|require\(\s*["']@earendil-works\/)/;

test("only register.ts and extensions/index.ts import pi packages", () => {
  const offenders: string[] = [];
  for (const file of readdirSync(join(repoRoot, "src"))) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(join(repoRoot, "src", file), "utf8");
    if (PI_IMPORT.test(text) && file !== "register.ts") offenders.push(`src/${file}`);
  }
  assert.deepEqual(offenders, []);
  assert.equal(
    PI_IMPORT.test(readFileSync(join(repoRoot, "extensions", "index.ts"), "utf8")),
    true,
  );
});