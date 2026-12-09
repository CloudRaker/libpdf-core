/**
 * workerd throws "Illegal invocation" when `fetch` runs with a `this` other than
 * the global. These fetch stubs throw the same way, so a call such as
 * `this.fetchFn(url)` fails here as it does on Cloudflare Workers.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadFixture } from "../test-utils";
import { buildCertificateChain } from "./aia";
import { DefaultRevocationProvider } from "./revocation";
import { HttpTimestampAuthority } from "./timestamp";
import type { FetchFn } from "./utils";

function workerdFetch() {
  const urls: string[] = [];
  const fetch = function (this: unknown, input: string | URL | Request): Promise<Response> {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Illegal invocation");
    }
    urls.push(input instanceof Request ? input.url : String(input));

    return Promise.resolve(new Response(null, { status: 503 }));
  };

  return { fetch: fetch as FetchFn, urls };
}

const realCert = (name: string) => loadFixture("certificates", `real/${name}`);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetch receiver", () => {
  it("timestamp authority calls the global fetch without a receiver", async () => {
    const stub = workerdFetch();
    vi.stubGlobal("fetch", stub.fetch);

    const tsa = new HttpTimestampAuthority("http://tsa.example");

    await expect(tsa.timestamp(new Uint8Array(32), "SHA-256")).rejects.toThrow("HTTP 503");
    expect(stub.urls).toEqual(["http://tsa.example"]);
  });

  it("timestamp authority calls a custom fetch without a receiver", async () => {
    const stub = workerdFetch();
    const tsa = new HttpTimestampAuthority("http://tsa.example", { fetch: stub.fetch });

    await expect(tsa.timestamp(new Uint8Array(32), "SHA-256")).rejects.toThrow("HTTP 503");
    expect(stub.urls).toEqual(["http://tsa.example"]);
  });

  it("revocation provider OCSP calls the global fetch without a receiver", async () => {
    const stub = workerdFetch();
    vi.stubGlobal("fetch", stub.fetch);

    const provider = new DefaultRevocationProvider();
    await provider.getOCSP(await realCert("amazon-0.der"), await realCert("amazon-1.der"));

    expect(stub.urls).toContain("http://ocsp.digicert.com");
  });

  it("revocation provider OCSP calls a custom fetch without a receiver", async () => {
    const stub = workerdFetch();

    const provider = new DefaultRevocationProvider({ fetch: stub.fetch });
    await provider.getOCSP(await realCert("amazon-0.der"), await realCert("amazon-1.der"));

    expect(stub.urls).toContain("http://ocsp.digicert.com");
  });

  it("revocation provider CRL calls a custom fetch without a receiver", async () => {
    const stub = workerdFetch();

    const provider = new DefaultRevocationProvider({ fetch: stub.fetch });
    await provider.getCRL(await realCert("amazon-0.der"));

    expect(stub.urls.length).toBeGreaterThan(0);
  });

  it("AIA chain building calls a custom fetch without a receiver", async () => {
    const stub = workerdFetch();

    await buildCertificateChain(await realCert("github-0.der"), {
      fetch: stub.fetch,
      maxChainLength: 1,
    }).catch(() => {});

    expect(stub.urls).toEqual([
      "http://crt.sectigo.com/SectigoPublicServerAuthenticationCADVE36.crt",
    ]);
  });
});
