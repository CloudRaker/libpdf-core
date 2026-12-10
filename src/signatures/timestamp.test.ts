import { PDF } from "#src/api/pdf";
import { loadFixture } from "#src/test-utils";
import { Integer, OctetString, Utf8String } from "asn1js";
import * as pkijs from "pkijs";
import { beforeAll, describe, expect, it } from "vitest";

import { OID_SHA256, OID_SIGNED_DATA, OID_TST_INFO } from "./oids";
import { assertTimestampToken } from "./timestamp";
import { TimestampError, type TimestampAuthority } from "./types";

let keys: CryptoKeyPair;
let certificate: pkijs.Certificate;

beforeAll(async () => {
  keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);

  const name = new pkijs.RelativeDistinguishedNames({
    typesAndValues: [
      new pkijs.AttributeTypeAndValue({
        type: "2.5.4.3",
        value: new Utf8String({ value: "Test TSA" }),
      }),
    ],
  });

  certificate = new pkijs.Certificate();
  certificate.version = 2;
  certificate.serialNumber = new Integer({ value: 1 });
  certificate.subject = name;
  certificate.issuer = name;
  certificate.notBefore.value = new Date("2020-01-01T00:00:00Z");
  certificate.notAfter.value = new Date("2040-01-01T00:00:00Z");

  await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
  await certificate.sign(keys.privateKey, "SHA-256");
});

const OID_ML_DSA_65 = "2.16.840.1.101.3.4.3.18";

/**
 * An RFC 3161 token over `digest`, declared as SHA-256. With `signatureOid`,
 * the SignerInfo names that algorithm instead of the one it was signed with.
 */
async function issueToken(digest: Uint8Array, signatureOid?: string): Promise<Uint8Array> {
  const tstInfo = new pkijs.TSTInfo({
    version: 1,
    policy: "1.2.3.4",
    messageImprint: new pkijs.MessageImprint({
      hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OID_SHA256 }),
      hashedMessage: new OctetString({ valueHex: digest.slice().buffer }),
    }),
    serialNumber: new Integer({ value: 1 }),
    genTime: new Date(),
  });

  const signedData = new pkijs.SignedData({
    version: 3,
    encapContentInfo: new pkijs.EncapsulatedContentInfo({
      eContentType: OID_TST_INFO,
      eContent: new OctetString({ valueHex: tstInfo.toSchema().toBER(false) }),
    }),
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({
          issuer: certificate.issuer,
          serialNumber: certificate.serialNumber,
        }),
      }),
    ],
    certificates: [certificate],
  });

  await signedData.sign(keys.privateKey, 0, "SHA-256");

  if (signatureOid) {
    signedData.signerInfos[0].signatureAlgorithm = new pkijs.AlgorithmIdentifier({
      algorithmId: signatureOid,
    });
  }

  const contentInfo = new pkijs.ContentInfo({
    contentType: OID_SIGNED_DATA,
    content: signedData.toSchema(true),
  });

  return new Uint8Array(contentInfo.toSchema().toBER(false));
}

describe("assertTimestampToken", () => {
  const digest = new Uint8Array(32).fill(7);

  it("accepts a token over the digest that was sent", async () => {
    await expect(
      assertTimestampToken(await issueToken(digest), digest, "SHA-256"),
    ).resolves.toBeUndefined();
  });

  it("rejects a token over another digest", async () => {
    const token = await issueToken(new Uint8Array(32).fill(8));

    await expect(assertTimestampToken(token, digest, "SHA-256")).rejects.toThrow(
      /does not cover the digest/,
    );
  });

  it("rejects a token that declares another digest algorithm", async () => {
    await expect(assertTimestampToken(await issueToken(digest), digest, "SHA-384")).rejects.toThrow(
      /does not cover the digest/,
    );
  });

  it("rejects a token whose signature was damaged", async () => {
    const token = await issueToken(digest);

    token[token.length - 1] ^= 0xff;

    await expect(assertTimestampToken(token, digest, "SHA-256")).rejects.toThrow(TimestampError);
  });

  it("rejects a token whose content changed after it was signed", async () => {
    const token = await issueToken(digest);
    const at = token.findIndex((_, i) => digest.every((byte, j) => token[i + j] === byte));

    token[at] ^= 0xff;

    await expect(assertTimestampToken(token, token.slice(at, at + 32), "SHA-256")).rejects.toThrow(
      /Invalid timestamp token/,
    );
  });

  it("compares only the imprint of a token signed with ML-DSA", async () => {
    await expect(
      assertTimestampToken(await issueToken(digest, OID_ML_DSA_65), digest, "SHA-256"),
    ).resolves.toBeUndefined();
  });

  it("rejects a token signed with ML-DSA over another digest", async () => {
    const token = await issueToken(new Uint8Array(32).fill(8), OID_ML_DSA_65);

    await expect(assertTimestampToken(token, digest, "SHA-256")).rejects.toThrow(
      /does not cover the digest/,
    );
  });

  it("rejects bytes that are not a token", async () => {
    await expect(
      assertTimestampToken(new Uint8Array([1, 2, 3, 4]), digest, "SHA-256"),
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

  it("fails when the authority returns a token for something else", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const tsa: TimestampAuthority = { timestamp: () => issueToken(new Uint8Array(32)) };

    await expect(pdf.addTimestamp({ timestampAuthority: tsa })).rejects.toThrow(TimestampError);
  });
});
