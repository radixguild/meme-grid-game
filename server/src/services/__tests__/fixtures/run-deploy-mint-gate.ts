/**
 * Entry point for deploy-mint-gate-env.test.ts: runs the real
 * deploy-mint-gate.ts in this process, with two things swapped first.
 *
 *   1. The tool's two fixed env files (server/secrets.env and server/.env) are
 *      redirected to fake files in the temp dir named by DEPLOY_ENV_TEST_DIR.
 *      Only those two exact paths are redirected, and only here: the tool has
 *      no switch for it, so "this project's own files only" stays a property
 *      of the tool. The real files are never opened, so the test reads the
 *      same on a machine that holds an operator's env.
 *   2. `fetch` is stubbed: it prints the URL and answers with an empty list,
 *      so nothing reaches a Gateway and the test can see which network the
 *      tool's signer chose.
 *
 * The tool reads process.argv itself; the test passes its flags after this
 * file's path.
 */
import fs from "fs";
import path from "path";

const dir = process.env.DEPLOY_ENV_TEST_DIR;
if (!dir) {
  console.error("DEPLOY_ENV_TEST_DIR is not set");
  process.exit(2);
}

const SERVER_DIR = path.resolve(__dirname, "../../../..");
const REDIRECT = new Map<string, string>([
  [path.join(SERVER_DIR, "secrets.env"), path.join(dir, "planted-secrets.txt")],
  [path.join(SERVER_DIR, ".env"), path.join(dir, "planted-env.txt")],
]);
const redirected = (p: unknown): unknown => (typeof p === "string" ? REDIRECT.get(path.resolve(p)) ?? p : p);

const realExistsSync = fs.existsSync;
const realReadFileSync = fs.readFileSync;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(fs as any).existsSync = (p: unknown) => realExistsSync(redirected(p) as fs.PathLike);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(fs as any).readFileSync = (p: unknown, ...rest: unknown[]) => (realReadFileSync as any)(redirected(p), ...rest);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).fetch = async (url: unknown) => {
  console.log(`FETCH ${String(url)}`);
  return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
};

// A dynamic import, so the swaps above are in place before the tool (and the
// signer it imports) is evaluated. The tool starts itself and sets the exit code.
void import("../../deploy-mint-gate");
