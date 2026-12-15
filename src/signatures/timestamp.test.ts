import { PDF } from "#src/api/pdf";
import { toArrayBuffer } from "#src/helpers/buffer";
import {
  fakeMlDsaTimestampAuthority,
  fakeTimestampAuthority,
  issueCertificate,
} from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import * as pkijs from "pkijs";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { OID_DATA, OID_ML_DSA_65 } from "./oids";
import { assertWellFormedTimestampToken } from "./timestamp";
import { TimestampError, type TimestampAuthority } from "./types";
import { hashData } from "./utils";

let tsa: TimestampAuthority;
let mlDsaTsa: TimestampAuthority;

beforeAll(async () => {
  tsa = fakeTimestampAuthority(await issueCertificate("Test TSA", { timeStamping: true }));
  mlDsaTsa = await fakeMlDsaTimestampAuthority();
});

/**
 * An RFC 3161 token over `digest`, declared as SHA-256. With `signatureOid`,
 * the SignerInfo names that algorithm instead of the one it was signed with.
 */
async function issueToken(digest: Uint8Array, signatureOid?: string): Promise<Uint8Array> {
  const token = await tsa.timestamp(digest, "SHA-256");

  if (!signatureOid) {
    return token;
  }

  const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(token));
  const signedData = new pkijs.SignedData({ schema: contentInfo.content });

  signedData.signerInfos[0].signatureAlgorithm = new pkijs.AlgorithmIdentifier({
    algorithmId: signatureOid,
  });
  contentInfo.content = signedData.toSchema(true);

  return new Uint8Array(contentInfo.toSchema().toBER(false));
}

describe("assertWellFormedTimestampToken", () => {
  const digest = new Uint8Array(32).fill(7);

  it("accepts a token over the digest that was sent", async () => {
    await expect(
      assertWellFormedTimestampToken(await issueToken(digest), digest, "SHA-256"),
    ).resolves.toBeUndefined();
  });

  it("rejects a token over another digest", async () => {
    const token = await issueToken(new Uint8Array(32).fill(8));

    await expect(assertWellFormedTimestampToken(token, digest, "SHA-256")).rejects.toThrow(
      /does not cover the digest/,
    );
  });

  it("rejects a token that declares another digest algorithm", async () => {
    await expect(
      assertWellFormedTimestampToken(await issueToken(digest), digest, "SHA-384"),
    ).rejects.toThrow(/does not cover the digest/);
  });

  it("rejects a token whose signature was damaged", async () => {
    const token = await issueToken(digest);

    token[token.length - 1] ^= 0xff;

    await expect(assertWellFormedTimestampToken(token, digest, "SHA-256")).rejects.toThrow(
      TimestampError,
    );
  });

  it("rejects a token whose content changed after it was signed", async () => {
    const token = await issueToken(digest);
    const at = token.findIndex((_, i) => digest.every((byte, j) => token[i + j] === byte));

    token[at] ^= 0xff;

    await expect(
      assertWellFormedTimestampToken(token, token.slice(at, at + 32), "SHA-256"),
    ).rejects.toThrow(/Invalid timestamp token/);
  });

  it("rejects a token whose signature algorithm cannot be verified", async () => {
    await expect(
      assertWellFormedTimestampToken(await issueToken(digest, OID_DATA), digest, "SHA-256"),
    ).rejects.toThrow(TimestampError);
  });

  it("accepts a token signed with ML-DSA over the digest that was sent", async () => {
    const token = await mlDsaTsa.timestamp(digest, "SHA-256");

    await expect(assertWellFormedTimestampToken(token, digest, "SHA-256")).resolves.toBeUndefined();
  });

  it("verifies ML-DSA without WebCrypto support, with @noble/post-quantum", async () => {
    const digest = await hashData(new Uint8Array([1, 2, 3]), "SHA-512");
    const token = await mlDsaTsa.timestamp(digest, "SHA-512");
    const importKey = vi
      .spyOn(crypto.subtle, "importKey")
      .mockRejectedValue(new DOMException("Unrecognized algorithm name", "NotSupportedError"));

    try {
      await expect(
        assertWellFormedTimestampToken(token, digest, "SHA-512"),
      ).resolves.toBeUndefined();
      await expect(
        assertWellFormedTimestampToken(token, digest, "SHA-512"),
      ).resolves.toBeUndefined();
      // The refusal is remembered: WebCrypto is asked once at most, and not at all
      // when an earlier test already got the refusal. The rest of this file uses the fallback.
      expect(importKey.mock.calls.length).toBeLessThanOrEqual(1);

      const damaged = token.slice();

      damaged[damaged.length - 1] ^= 1;
      await expect(assertWellFormedTimestampToken(damaged, digest, "SHA-512")).rejects.toThrow(
        TimestampError,
      );
    } finally {
      importKey.mockRestore();
    }
  });

  it("rejects a token signed with ML-DSA over another digest", async () => {
    const token = await mlDsaTsa.timestamp(new Uint8Array(32).fill(8), "SHA-256");

    await expect(assertWellFormedTimestampToken(token, digest, "SHA-256")).rejects.toThrow(
      /does not cover the digest/,
    );
  });

  it("rejects a token whose ML-DSA signature was damaged", async () => {
    const token = await mlDsaTsa.timestamp(digest, "SHA-256");

    token[token.length - 1] ^= 0xff;

    await expect(assertWellFormedTimestampToken(token, digest, "SHA-256")).rejects.toThrow(
      /does not verify/,
    );
  });

  it("rejects a token that names ML-DSA but was signed with another key", async () => {
    await expect(
      assertWellFormedTimestampToken(await issueToken(digest, OID_ML_DSA_65), digest, "SHA-256"),
    ).rejects.toThrow(/does not verify/);
  });

  it("rejects bytes that are not a token", async () => {
    await expect(
      assertWellFormedTimestampToken(new Uint8Array([1, 2, 3, 4]), digest, "SHA-256"),
    ).rejects.toThrow(TimestampError);
  });
});

describe("PDF.addTimestamp", () => {
  it("embeds a token that covers the document", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const tsa: TimestampAuthority = { timestamp: digest => issueToken(digest) };

    await pdf.addTimestamp({ timestampAuthority: tsa });

    expect(pdf.getForm()?.getSignatureFields()).toHaveLength(1);
  });

  it("embeds a token signed with ML-DSA over a SHA-512 digest", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

    await pdf.addTimestamp({ timestampAuthority: mlDsaTsa, digestAlgorithm: "SHA-512" });

    expect(pdf.getForm()?.getSignatureFields()).toHaveLength(1);
  });

  it("fails when the authority returns a token for something else", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const tsa: TimestampAuthority = { timestamp: () => issueToken(new Uint8Array(32)) };

    await expect(pdf.addTimestamp({ timestampAuthority: tsa })).rejects.toThrow(TimestampError);
  });
});
