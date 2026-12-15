import { fakeMlDsaTimestampAuthority } from "#src/test-pki";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { assertWellFormedTimestampToken } from "./timestamp";
import { TimestampError, type TimestampAuthority } from "./types";
import { hashData } from "./utils";

// The order of these tests matters: the module remembers a NotSupportedError.
describe("ML-DSA verification backends", () => {
  let digest: Uint8Array;
  let token: Uint8Array;
  let tsa: TimestampAuthority;

  beforeAll(async () => {
    tsa = await fakeMlDsaTimestampAuthority();
    digest = await hashData(new Uint8Array([1, 2, 3]), "SHA-512");
    token = await tsa.timestamp(digest, "SHA-512");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const verify = () => assertWellFormedTimestampToken(token, digest, "SHA-512");

  it("does not fall back when WebCrypto refuses the key: the signature does not verify", async () => {
    const importKey = vi
      .spyOn(crypto.subtle, "importKey")
      .mockRejectedValue(new DOMException("Invalid keyData", "DataError"));

    // With the fallback, @noble/post-quantum would accept this good token
    await expect(verify()).rejects.toThrow(/signature does not verify/);
    expect(importKey).toHaveBeenCalledTimes(1);

    // The refusal of one key does not switch WebCrypto off
    await expect(verify()).rejects.toThrow(TimestampError);
    expect(importKey).toHaveBeenCalledTimes(2);

    vi.restoreAllMocks();
    await expect(verify()).resolves.toBeUndefined();
  });

  it("falls back to @noble/post-quantum when WebCrypto has no ML-DSA, and remembers it", async () => {
    const importKey = vi
      .spyOn(crypto.subtle, "importKey")
      .mockRejectedValue(new DOMException("Unrecognized algorithm name", "NotSupportedError"));

    await expect(verify()).resolves.toBeUndefined();
    await expect(verify()).resolves.toBeUndefined();
    // Asked once at most, and not at all in a runtime that already refused in the test above
    expect(importKey.mock.calls.length).toBeLessThanOrEqual(1);

    const damaged = token.slice();

    damaged[damaged.length - 1] ^= 1;
    await expect(assertWellFormedTimestampToken(damaged, digest, "SHA-512")).rejects.toThrow(
      TimestampError,
    );
  });
});
