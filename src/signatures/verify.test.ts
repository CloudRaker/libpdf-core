import { PDF } from "#src/api/pdf";
import { toArrayBuffer } from "#src/helpers/buffer";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfName } from "#src/objects/pdf-name";
import { PdfNumber } from "#src/objects/pdf-number";
import { PdfString } from "#src/objects/pdf-string";
import { P12Signer } from "#src/signatures/signers";
import { extractCmsCertificates } from "#src/signatures/utils";
import { loadFixture } from "#src/test-utils";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { beforeAll, describe, expect, it } from "vitest";

import { getCrypto } from "./crypto/crypto-engine";
import { parseTrustedCertificates, verifyByteRange, verifyDetachedCms } from "./verify";

const RSA_P12 = "test-signer-aes256.p12";
const EC_P12 = "test-signer-ec-p256-aes256.p12";

async function loadSigner(filename: string): Promise<P12Signer> {
  return P12Signer.create(await loadFixture("certificates", filename), "test123");
}

async function signFixture(
  signer: P12Signer,
  options: { subFilter?: "adbe.pkcs7.detached" | "ETSI.CAdES.detached"; fieldName?: string } = {},
): Promise<Uint8Array> {
  const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
  const { bytes } = await pdf.sign({ signer, reason: "Approved", ...options });

  return bytes;
}

function spkiOf(certificateDer: Uint8Array): Uint8Array {
  const certificate = pkijs.Certificate.fromBER(toArrayBuffer(certificateDer));

  return new Uint8Array(certificate.subjectPublicKeyInfo.toSchema().toBER(false));
}

async function readByteRange(bytes: Uint8Array): Promise<number[]> {
  const pdf = await PDF.load(bytes);
  const field = pdf
    .getForm()!
    .getSignatureFields()
    .find(f => f.isSigned())!;
  const range = field.getSignatureDict()!.getArray("ByteRange")!;

  return range.toArray().map(n => (n as PdfNumber).value);
}

/** Append an incremental update that edits the first signature dictionary. */
async function updateSignatureDict(
  bytes: Uint8Array,
  edit: (dict: NonNullable<ReturnType<typeof signatureDictOf>>) => void,
): Promise<Uint8Array> {
  const pdf = await PDF.load(bytes);

  edit(signatureDictOf(pdf)!);

  return pdf.save({ incremental: true });
}

function signatureDictOf(pdf: PDF) {
  return pdf.getForm()!.getSignatureFields()[0].getSignatureDict();
}

function indexOf(haystack: Uint8Array, needle: string): number {
  return Buffer.from(haystack).indexOf(needle, 0, "latin1");
}

describe("PDF.verifySignature", () => {
  let rsaSigner: P12Signer;
  let ecSigner: P12Signer;
  let rsaSigned: Uint8Array;

  beforeAll(async () => {
    rsaSigner = await loadSigner(RSA_P12);
    ecSigner = await loadSigner(EC_P12);
    rsaSigned = await signFixture(rsaSigner);
  });

  it("verifies a CAdES signature from an RSA key under its certificate", async () => {
    const verified = await PDF.verifySignature(rsaSigned, {
      trustedCertificates: [rsaSigner.certificate],
    });

    expect(verified).not.toBeNull();
    expect(verified!.signerSpki).toEqual(spkiOf(rsaSigner.certificate));
    expect(verified!.fieldName).toBe("Signature_1");
    expect(verified!.revision).toEqual(rsaSigned);
  });

  it("verifies a signature from an EC P-256 key", async () => {
    const bytes = await signFixture(ecSigner);

    const verified = await PDF.verifySignature(bytes, {
      trustedCertificates: [ecSigner.certificate],
    });

    expect(verified?.signerSpki).toEqual(spkiOf(ecSigner.certificate));
  });

  it("verifies an adbe.pkcs7.detached signature", async () => {
    const bytes = await signFixture(rsaSigner, { subFilter: "adbe.pkcs7.detached" });

    const verified = await PDF.verifySignature(bytes, {
      trustedCertificates: [rsaSigner.certificate],
    });

    expect(verified?.signerSpki).toEqual(spkiOf(rsaSigner.certificate));
  });

  it("returns null when the signer's key is not trusted", async () => {
    const verified = await PDF.verifySignature(rsaSigned, {
      trustedCertificates: [ecSigner.certificate],
    });

    expect(verified).toBeNull();
  });

  it("returns null with no trusted certificates", async () => {
    expect(await PDF.verifySignature(rsaSigned, { trustedCertificates: [] })).toBeNull();
  });

  it("accepts the signer among several trusted certificates", async () => {
    const verified = await PDF.verifySignature(rsaSigned, {
      trustedCertificates: [ecSigner.certificate, rsaSigner.certificate],
    });

    expect(verified?.signerSpki).toEqual(spkiOf(rsaSigner.certificate));
  });

  it("returns null when one signed byte changes", async () => {
    const tampered = rsaSigned.slice();
    const at = indexOf(tampered, "(Approved)");

    expect(at).toBeGreaterThan(0);
    tampered[at + 1] = "a".charCodeAt(0);

    const verified = await PDF.verifySignature(tampered, {
      trustedCertificates: [rsaSigner.certificate],
    });

    expect(verified).toBeNull();
  });

  it("verifies after an incremental update and excludes the update from the revision", async () => {
    const pdf = await PDF.load(rsaSigned);

    pdf.setTitle("Changed after signing");

    const updated = await pdf.save({ incremental: true });

    expect(updated.length).toBeGreaterThan(rsaSigned.length);

    const verified = await PDF.verifySignature(updated, {
      trustedCertificates: [rsaSigner.certificate],
    });

    expect(verified).not.toBeNull();
    expect(verified!.revision).toEqual(rsaSigned);
    expect((await PDF.load(verified!.revision)).getTitle()).toBeUndefined();
  });

  it("reports the field name of the signed revision, not a later rename", async () => {
    const pdf = await PDF.load(rsaSigned);
    const field = pdf.getForm()!.getSignatureFields()[0];

    // oxlint-disable-next-line typescript/no-explicit-any
    (field as any).dict.set("T", PdfString.fromString("Renamed"));

    const updated = await pdf.save({ incremental: true });

    expect((await PDF.load(updated)).getForm()!.getSignatureFields()[0].name).toBe("Renamed");

    const verified = await PDF.verifySignature(updated, {
      trustedCertificates: [rsaSigner.certificate],
    });

    expect(verified?.fieldName).toBe("Signature_1");
  });

  it("returns the first signature that verifies when there are several", async () => {
    const pdf = await PDF.load(rsaSigned);
    const { bytes: twice } = await pdf.sign({ signer: ecSigner, fieldName: "Second" });

    const first = await PDF.verifySignature(twice, {
      trustedCertificates: [rsaSigner.certificate, ecSigner.certificate],
    });

    expect(first?.fieldName).toBe("Signature_1");
    expect(first?.revision).toEqual(rsaSigned);

    const second = await PDF.verifySignature(twice, {
      trustedCertificates: [ecSigner.certificate],
    });

    expect(second?.fieldName).toBe("Second");
    expect(second?.revision).toEqual(twice);
  });

  it("returns null when an update moves the ByteRange start off 0", async () => {
    const [, gapStart, gapEnd, tail] = await readByteRange(rsaSigned);
    const updated = await updateSignatureDict(rsaSigned, dict => {
      dict.set(
        "ByteRange",
        PdfArray.of(
          PdfNumber.of(1),
          PdfNumber.of(gapStart - 1),
          PdfNumber.of(gapEnd),
          PdfNumber.of(tail),
        ),
      );
    });

    expect(
      await PDF.verifySignature(updated, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("returns null when an update makes the ByteRange run past the file", async () => {
    const [, gapStart, gapEnd] = await readByteRange(rsaSigned);
    const updated = await updateSignatureDict(rsaSigned, dict => {
      dict.set(
        "ByteRange",
        PdfArray.of(
          PdfNumber.of(0),
          PdfNumber.of(gapStart),
          PdfNumber.of(gapEnd),
          PdfNumber.of(10_000_000),
        ),
      );
    });

    expect(
      await PDF.verifySignature(updated, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("skips signatures with an unsupported sub-filter", async () => {
    const updated = await updateSignatureDict(rsaSigned, dict => {
      dict.set("SubFilter", PdfName.of("adbe.x509.rsa_sha1"));
    });

    expect(
      await PDF.verifySignature(updated, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("verifies zero-padded /Contents", async () => {
    const [, gapStart, gapEnd] = await readByteRange(rsaSigned);
    const contents = new TextDecoder().decode(rsaSigned.subarray(gapStart, gapEnd));

    expect(contents).toMatch(/^<[0-9a-fA-F]+?(00)+>$/);
    expect(contents.endsWith("0000000000>")).toBe(true);

    const verified = await PDF.verifySignature(rsaSigned, {
      trustedCertificates: [rsaSigner.certificate],
    });

    expect(verified).not.toBeNull();
  });

  it("verifies a signature written by another tool in an encrypted file", async () => {
    const bytes = await loadFixture("encryption", "issue17069.pdf");
    const [, gapStart, gapEnd, tail] = await readByteRange(bytes);
    const cms = Buffer.from(
      new TextDecoder().decode(bytes.subarray(gapStart + 1, gapEnd - 1)),
      "hex",
    );
    const [signerCertificate] = extractCmsCertificates(new Uint8Array(cms));

    const verified = await PDF.verifySignature(bytes, {
      trustedCertificates: [signerCertificate],
    });

    expect(verified).not.toBeNull();
    expect(verified!.revision.length).toBe(gapEnd + tail);
  });

  it("ignores a usage-rights signature outside the form fields", async () => {
    // sample_form.pdf carries only a /Perms /UR3 signature, which is not a signed field.
    const bytes = await loadFixture("forms", "sample_form.pdf");
    const at = indexOf(bytes, "/Contents<") + "/Contents<".length;
    const end = bytes.indexOf(">".charCodeAt(0), at);
    const cms = Buffer.from(new TextDecoder().decode(bytes.subarray(at, end)), "hex");
    const [certificate] = extractCmsCertificates(new Uint8Array(cms));

    expect(await PDF.verifySignature(bytes, { trustedCertificates: [certificate] })).toBeNull();
  });

  it("returns null for bytes that are not a PDF", async () => {
    const garbage = new TextEncoder().encode("not a pdf at all");

    expect(
      await PDF.verifySignature(garbage, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("returns null for an unsigned PDF", async () => {
    const bytes = await loadFixture("basic", "rot0.pdf");

    expect(
      await PDF.verifySignature(bytes, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("returns null for a truncated signed file", async () => {
    const truncated = rsaSigned.slice(0, rsaSigned.length - 200);

    expect(
      await PDF.verifySignature(truncated, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("returns null when /Contents is not a hex string", async () => {
    const [, gapStart] = await readByteRange(rsaSigned);
    const tampered = rsaSigned.slice();

    tampered[gapStart + 1] = "z".charCodeAt(0);

    expect(
      await PDF.verifySignature(tampered, { trustedCertificates: [rsaSigner.certificate] }),
    ).toBeNull();
  });

  it("throws when a trusted certificate cannot be parsed", async () => {
    await expect(
      PDF.verifySignature(rsaSigned, { trustedCertificates: [new Uint8Array([1, 2, 3])] }),
    ).rejects.toThrow(/Trusted certificate 0/);
  });

  it("does not modify the input bytes", async () => {
    const copy = rsaSigned.slice();

    await PDF.verifySignature(rsaSigned, { trustedCertificates: [rsaSigner.certificate] });

    expect(rsaSigned).toEqual(copy);
  });
});

describe("verifyByteRange", () => {
  let signer: P12Signer;
  let signed: Uint8Array;
  let range: number[];

  beforeAll(async () => {
    signer = await loadSigner(RSA_P12);
    signed = await signFixture(signer);
    range = await readByteRange(signed);
  });

  it("rejects a range that does not start at 0 even when its bytes verify", async () => {
    const trusted = parseTrustedCertificates([signer.certificate]);
    const [, gapStart, gapEnd, tail] = range;
    const shifted = new Uint8Array(signed.length + 1);

    shifted[0] = 0x25;
    shifted.set(signed, 1);

    const cms = Buffer.from(
      new TextDecoder().decode(signed.subarray(gapStart + 1, gapEnd - 1)),
      "hex",
    );
    const covered = new Uint8Array(gapStart + tail);

    covered.set(shifted.subarray(1, gapStart + 1));
    covered.set(shifted.subarray(gapEnd + 1, gapEnd + 1 + tail), gapStart);

    // The shifted spans hold the signed bytes, so only the start check rejects them.
    expect(await verifyDetachedCms(new Uint8Array(cms), covered, trusted)).not.toBeNull();
    expect(await verifyByteRange(shifted, [1, gapStart, gapEnd + 1, tail], trusted)).toBeNull();
    expect(await verifyByteRange(signed, range, trusted)).not.toBeNull();
  });

  it("rejects a range that ends past the file", async () => {
    const trusted = parseTrustedCertificates([signer.certificate]);
    const [, gapStart, gapEnd, tail] = range;

    expect(await verifyByteRange(signed, [0, gapStart, gapEnd, tail + 1], trusted)).toBeNull();
  });

  it("rejects malformed ranges", async () => {
    const trusted = parseTrustedCertificates([signer.certificate]);
    const [, gapStart, gapEnd, tail] = range;

    for (const bad of [
      [0, gapStart, gapEnd],
      [0, gapStart, gapEnd, tail, 0],
      [0, gapStart, gapEnd, Number.NaN],
      [0, -1, gapEnd, tail],
      [0, gapEnd, gapStart, tail],
      [0, gapStart + 0.5, gapEnd, tail],
    ]) {
      expect(await verifyByteRange(signed, bad, trusted)).toBeNull();
    }
  });
});

describe("verifyDetachedCms", () => {
  it("rejects a CMS that carries its own content", async () => {
    const signer = await loadSigner(RSA_P12);
    const signed = await signFixture(signer);
    const [, gapStart, gapEnd, tail] = await readByteRange(signed);
    const trusted = parseTrustedCertificates([signer.certificate]);

    const covered = new Uint8Array(gapStart + tail);

    covered.set(signed.subarray(0, gapStart));
    covered.set(signed.subarray(gapEnd, gapEnd + tail), gapStart);

    const cms = Buffer.from(
      new TextDecoder().decode(signed.subarray(gapStart + 1, gapEnd - 1)),
      "hex",
    );
    const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(new Uint8Array(cms)));
    const signedData = new pkijs.SignedData({ schema: contentInfo.content });

    signedData.encapContentInfo.eContent = new asn1js.OctetString({ valueHex: covered });

    const attached = new Uint8Array(
      new pkijs.ContentInfo({
        contentType: contentInfo.contentType,
        content: signedData.toSchema(true),
      })
        .toSchema()
        .toBER(false),
    );
    const other = new TextEncoder().encode("some other document");

    // pkijs verifies the embedded content, ignoring the data it is given.
    const reparsed = new pkijs.SignedData({
      schema: pkijs.ContentInfo.fromBER(toArrayBuffer(attached)).content,
    });

    expect(
      await reparsed.verify(
        { signer: 0, data: toArrayBuffer(other), checkChain: false },
        getCrypto(),
      ),
    ).toBe(true);
    expect(await verifyDetachedCms(attached, other, trusted)).toBeNull();
  });

  it("finds a signer certificate that is not embedded among the trusted ones", async () => {
    const signer = await loadSigner(EC_P12);
    const signed = await signFixture(signer);
    const [, gapStart, gapEnd, tail] = await readByteRange(signed);

    const covered = new Uint8Array(gapStart + tail);

    covered.set(signed.subarray(0, gapStart));
    covered.set(signed.subarray(gapEnd, gapEnd + tail), gapStart);

    const cms = Buffer.from(
      new TextDecoder().decode(signed.subarray(gapStart + 1, gapEnd - 1)),
      "hex",
    );
    const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(new Uint8Array(cms)));
    const signedData = new pkijs.SignedData({ schema: contentInfo.content });

    signedData.certificates = undefined;

    const bare = new Uint8Array(
      new pkijs.ContentInfo({
        contentType: contentInfo.contentType,
        content: signedData.toSchema(true),
      })
        .toSchema()
        .toBER(false),
    );

    expect(extractCmsCertificates(bare)).toHaveLength(0);
    expect(
      await verifyDetachedCms(bare, covered, parseTrustedCertificates([signer.certificate])),
    ).toEqual(spkiOf(signer.certificate));

    const other = await loadSigner(RSA_P12);

    expect(
      await verifyDetachedCms(bare, covered, parseTrustedCertificates([other.certificate])),
    ).toBeNull();
  });

  it("returns null for bytes that are not CMS", async () => {
    const signer = await loadSigner(RSA_P12);
    const trusted = parseTrustedCertificates([signer.certificate]);

    expect(
      await verifyDetachedCms(new Uint8Array([0x30, 0x03, 1, 2]), new Uint8Array(1), trusted),
    ).toBeNull();
  });
});
