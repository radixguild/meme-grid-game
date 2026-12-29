/**
 * The payout sheet is run by hand next to the game database. It must not load
 * the server's env files: config/load-env reads `.env` and `secrets.env`
 * (signing key included) into the process and lets them replace the DB_PATH
 * and RADIX_NETWORK the operator typed.
 *
 * A test run loads neither file whatever is imported, so the rule is pinned on
 * the import graph, not on an effect: after the tool is loaded, neither
 * config/env, config/load-env nor dotenv may be among the loaded modules.
 *
 * This file imports nothing but the tool, so everything in the module cache
 * below came in through it.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const loadedBefore = new Set(Object.keys(require.cache));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const tool = require("../payout-sheet") as typeof import("../payout-sheet");

const loaded = Object.keys(require.cache)
  .filter((file) => !loadedBefore.has(file))
  .map((file) => file.split(path.sep).join("/"));

const FORBIDDEN = [/\/src\/config\/load-env\.[cm]?[jt]s$/, /\/src\/config\/env\.[cm]?[jt]s$/, /\/node_modules\/dotenv\//];

describe("payout-sheet import graph", () => {
  it("the module cache shows what the tool pulled in (the check below is not empty)", () => {
    assert.equal(typeof tool.readNetwork, "function");
    for (const expected of ["/src/tools/payout-sheet.ts", "/src/services/payout.ts", "/src/db/connection.ts"]) {
      assert.ok(loaded.some((file) => file.endsWith(expected)), `${expected} is in the module cache`);
    }
  });

  it("loads no env file loader: not config/env, not config/load-env, not dotenv", () => {
    const hits = loaded.filter((file) => FORBIDDEN.some((re) => re.test(file)));
    assert.deepEqual(hits, []);
  });

  it("the forbidden patterns do match the real loader files", () => {
    const config = path.resolve(__dirname, "../../config");
    for (const name of ["load-env.ts", "env.ts"]) {
      const file = path.join(config, name);
      assert.ok(fs.existsSync(file), `${name} exists`);
      assert.ok(FORBIDDEN.some((re) => re.test(file.split(path.sep).join("/"))), `${name} is matched`);
    }
  });

  it("its source names no env loader either", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../payout-sheet.ts"), "utf8");
    const imports = src.split("\n").filter((line) => /^\s*import\b|require\(/.test(line));
    assert.ok(imports.length > 0);
    for (const line of imports) assert.doesNotMatch(line, /config\/(load-)?env|dotenv/, line);
  });
});
