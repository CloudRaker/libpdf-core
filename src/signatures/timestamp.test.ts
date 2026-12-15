import { PDF } from "#src/api/pdf";
import { toArrayBuffer } from "#src/helpers/buffer";
import {
  fakeMlDsaTimestampAuthority,
  fakeTimestampAuthority,
  fakeTsaFetch,
  issueCertificate,
  type TestCertificate,
} from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import { Integer } from "asn1js";
import * as pkijs from "pkijs";
import { beforeAll, describe, expect, it } from "vitest";

import { OID_DATA, OID_ML_DSA_65 } from "./oids";
import { assertWellFormedTimestampToken, HttpTimestampAuthority } from "./timestamp";
import { TimestampError, type TimestampAuthority } from "./types";

let tsaCertificate: TestCertificate;
let tsa: TimestampAuthority;
let mlDsaTsa: TimestampAuthority;

beforeAll(async () => {
  tsaCertificate = await issueCertificate("Test TSA", { timeStamping: true });
  tsa = fakeTimestampAuthority(tsaCertificate);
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

describe("HttpTimestampAuthority nonce", () => {
  const digest = new Uint8Array(32).fill(7);

  const authority = (nonceOf?: (requested: Integer | undefined) => Integer | undefined) =>
    new HttpTimestampAuthority("http://tsa.test/", {
      fetch: fakeTsaFetch(tsaCertificate, [tsaCertificate], nonceOf),
    });

  const nonceOf = (token: Uint8Array) => {
    const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(token));
    const signedData = new pkijs.SignedData({ schema: contentInfo.content });
    const tstInfo = pkijs.TSTInfo.fromBER(signedData.encapContentInfo.eContent!.getValue());

    return tstInfo.nonce!.valueBlock.valueHexView;
  };

  it("accepts a token that carries the nonce of the request", async () => {
    const token = await authority().timestamp(digest, "SHA-256");

    expect(nonceOf(token)).toHaveLength(8);
  });

  it("sends another nonce with each request", async () => {
    const first = await authority().timestamp(digest, "SHA-256");
    const second = await authority().timestamp(digest, "SHA-256");

    expect(nonceOf(first)).not.toEqual(nonceOf(second));
  });

  it("accepts the nonce with a leading zero byte", async () => {
    const padded = (requested: Integer | undefined) =>
      new Integer({
        valueHex: toArrayBuffer(new Uint8Array([0, ...requested!.valueBlock.valueHexView])),
      });

    await expect(authority(padded).timestamp(digest, "SHA-256")).resolves.toBeInstanceOf(
      Uint8Array,
    );
  });

  it("rejects a token without a nonce", async () => {
    await expect(authority(() => undefined).timestamp(digest, "SHA-256")).rejects.toThrow(
      new TimestampError("Timestamp token does not carry the nonce that was sent"),
    );
  });

  it("rejects a token with another nonce", async () => {
    const other = () => new Integer({ value: 12345 });

    await expect(authority(other).timestamp(digest, "SHA-256")).rejects.toThrow(
      new TimestampError("Timestamp token does not carry the nonce that was sent"),
    );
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
