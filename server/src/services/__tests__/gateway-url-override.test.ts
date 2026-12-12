/**
 * One setting, RADIX_GATEWAY_URL, must re-point every server-side Gateway call:
 * the signer (submits and polls transactions, used by minting and claims) and the
 * read client in gateway.ts. Before this, signer.ts hard-coded the public Gateway,
 * so moving off it needed a code change. Both modules read the URL at load, so
 * the environment is set before they are imported. GATEWAY_URL points at a port
 * nothing listens on, so a call that ignored RADIX_GATEWAY_URL would fail.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

const seen: string[] = [];
const stub = http.createServer((req, res) => {
  seen.push(req.url ?? "");
  req.resume();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("{}");
});

let stubUrl = "";
let signer: typeof import("../signer");
let gateway: typeof import("../gateway");

describe("RADIX_GATEWAY_URL re-points server Gateway calls", () => {
  before(async () => {
    stub.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => stub.once("listening", resolve));
    stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    process.env.RADIX_GATEWAY_URL = stubUrl;
    process.env.GATEWAY_URL = "http://127.0.0.1:9";
    signer = await import("../signer");
    gateway = await import("../gateway");
  });

  after(async () => {
    delete process.env.RADIX_GATEWAY_URL;
    delete process.env.GATEWAY_URL;
    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it("the signer uses RADIX_GATEWAY_URL instead of the hard-coded public Gateway", () => {
    assert.equal(signer.GATEWAY_URL, stubUrl);
  });

  it("the read client prefers RADIX_GATEWAY_URL over the older GATEWAY_URL", async () => {
    await gateway.getNetworkStatus();
    assert.deepEqual(seen, ["/status/gateway-status"]);
  });
});
