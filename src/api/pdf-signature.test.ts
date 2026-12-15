import { PDF } from "#src/api/pdf";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfNumber } from "#src/objects/pdf-number";
import { PKCS7DetachedBuilder } from "#src/signatures/formats/pkcs7-detached";
import { embedSignature } from "#src/signatures/prepared";
import { P12Signer } from "#src/signatures/signers";
import { PlaceholderError } from "#src/signatures/types";
import { hashData } from "#src/signatures/utils";
import { PinnedKeyVerifier } from "#src/signatures/verifiers";
import { createTsaChain, fakeTimestampAuthority } from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import { beforeAll, describe, expect, it } from "vitest";

let rsaSigner: P12Signer;
let ecSigner: P12Signer;
let linearized: Uint8Array;

beforeAll(async () => {
  rsaSigner = await P12Signer.create(
    await loadFixture("certificates", "test-signer-aes256.p12"),
    "test123",
  );
  ecSigner = await P12Signer.create(
    await loadFixture("certificates", "test-signer-ec-p256-aes256.p12"),
    "test123",
  );
  linearized = await loadFixture("basic", "rot0-linearized.pdf");
});

describe("sign() on a linearized document", () => {
  it("can save incrementally", async () => {
    const pdf = await PDF.load(linearized);

    expect(pdf.isLinearized).toBe(true);
    expect(pdf.canSaveIncrementally()).toBeNull();
  });

  it("appends the signature and leaves the original bytes in place", async () => {
    const pdf = await PDF.load(linearized);
    const { bytes, warnings } = await pdf.sign({ signer: rsaSigner });

    expect(bytes.subarray(0, linearized.length)).toEqual(linearized);
    expect(warnings.join()).not.toMatch(/full save/);
    expect(pdf.warnings.join()).not.toMatch(/full save/);
    expect(await new PinnedKeyVerifier([rsaSigner.certificate]).verify(bytes)).not.toBeNull();
  });

  it("keeps the first signature valid when a second one is added", async () => {
    const { bytes: once } = await (await PDF.load(linearized)).sign({ signer: rsaSigner });
    const { bytes: twice } = await (await PDF.load(once)).sign({ signer: ecSigner });

    expect(twice.subarray(0, once.length)).toEqual(once);

    const first = await new PinnedKeyVerifier([rsaSigner.certificate]).verify(twice);
    const second = await new PinnedKeyVerifier([ecSigner.certificate]).verify(twice);

    expect(first?.revision).toEqual(once);
    expect(second?.revision).toEqual(twice);
  });

  it("stays readable after the update", async () => {
    const { bytes } = await (await PDF.load(linearized)).sign({ signer: rsaSigner });
    const reloaded = await PDF.load(bytes);

    expect(reloaded.recoveredViaBruteForce).toBe(false);
    // Longer than /L now, so no longer linearized
    expect(reloaded.isLinearized).toBe(false);
    expect(reloaded.getPageCount()).toBe(1);
    expect(reloaded.getForm()?.getSignatureFields()).toHaveLength(1);
  });
});

describe("sign() when an incremental save is not possible", () => {
  it("throws when the document already holds a signature", async () => {
    const { bytes } = await (
      await PDF.load(await loadFixture("basic", "rot0.pdf"))
    ).sign({ signer: rsaSigner });
    const pdf = await PDF.load(bytes);

    Object.assign(pdf, { _recoveredViaBruteForce: true });

    await expect(pdf.sign({ signer: ecSigner })).rejects.toMatchObject({
      code: "INCREMENTAL_SAVE_BLOCKED",
    });
  });

  it("signs with a full save when there is no signature to protect", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

    Object.assign(pdf, { _recoveredViaBruteForce: true });

    const { bytes } = await pdf.sign({ signer: rsaSigner });

    expect(await new PinnedKeyVerifier([rsaSigner.certificate]).verify(bytes)).not.toBeNull();
  });
});

describe("prepareSignature()", () => {
  const blob = new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]);
  const find = (bytes: Uint8Array, text: string) =>
    new TextDecoder("latin1").decode(bytes).indexOf(text);

  async function prepare(estimatedSize = 512) {
    const pdf = await PDF.load(linearized);

    return pdf.prepareSignature({ fieldName: "Approval", estimatedSize });
  }

  it("keeps the original bytes and reserves /Contents", async () => {
    const prepared = await prepare();

    expect(prepared.bytes.subarray(0, linearized.length)).toEqual(linearized);
    expect(prepared.contentsSize).toBe(512);
    expect(find(prepared.bytes, "Approval")).not.toBe(-1);
  });

  it("/ByteRange covers everything except /Contents", async () => {
    const { bytes, byteRange } = await prepare();
    const [offset1, length1, offset2, length2] = byteRange;
    const text = new TextDecoder("latin1").decode(bytes);
    const stored = /\/ByteRange\s*\[(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text);

    expect(stored?.slice(1).map(Number)).toEqual([...byteRange]);
    expect(offset1).toBe(0);
    expect(bytes[length1]).toBe(0x3c);
    expect(bytes[offset2 - 1]).toBe(0x3e);
    expect(offset2 + length2).toBe(bytes.length);
    // The gap is the hex string and nothing else: 2 hex chars per byte
    expect(offset2 - 1 - (length1 + 1)).toBe(1024);
  });

  it("signedBytes() equals the covered ranges", async () => {
    const prepared = await prepare();
    const [, length1, offset2] = prepared.byteRange;
    const expected = new Uint8Array([
      ...prepared.bytes.subarray(0, length1),
      ...prepared.bytes.subarray(offset2),
    ]);

    expect(prepared.signedBytes()).toEqual(expected);
  });

  it("embeds an arbitrary DER blob, padded with zeros", async () => {
    const prepared = await prepare();
    const signed = prepared.embed(blob);
    const [, length1] = prepared.byteRange;
    const hex = new TextDecoder().decode(signed.subarray(length1 + 1, length1 + 1 + 1024));

    expect(hex.startsWith("3003020100")).toBe(true);
    expect(/^0+$/.test(hex.slice(10))).toBe(true);
    expect(signed.length).toBe(prepared.bytes.length);
    // The covered bytes do not change
    expect(await hashData(signed.subarray(0, length1), "SHA-256")).toEqual(
      await hashData(prepared.bytes.subarray(0, length1), "SHA-256"),
    );
    // The prepared bytes stay unchanged
    expect(prepared.bytes[length1 + 1]).toBe(0x30);
  });

  it("throws when the CMS is larger than the reserved space", async () => {
    const prepared = await prepare(16);

    expect(() => prepared.embed(new Uint8Array(17))).toThrow(PlaceholderError);
    expect(() => prepared.embed(new Uint8Array(16))).not.toThrow();
  });

  it("embedSignature() works on the bytes alone", async () => {
    const prepared = await prepare();

    expect(embedSignature(prepared.bytes, blob)).toEqual(prepared.embed(blob));
    expect(() => embedSignature(prepared.bytes, new Uint8Array(600))).toThrow(PlaceholderError);
  });

  it("produces a signature that verifies, with a CMS built outside the library", async () => {
    const pdf = await PDF.load(linearized);
    const prepared = await pdf.prepareSignature({
      subFilter: "adbe.pkcs7.detached",
      estimatedSize: 8192,
    });
    const signedData = await new PKCS7DetachedBuilder().create({
      signer: rsaSigner,
      documentHash: await hashData(prepared.signedBytes(), "SHA-256"),
      digestAlgorithm: "SHA-256",
      signingTime: new Date(),
    });
    const signed = prepared.embed(signedData.toDER());
    const result = await new PinnedKeyVerifier([rsaSigner.certificate]).verify(signed);

    expect(result).not.toBeNull();
  });

  it("accepts a /SubFilter that sign() does not know", async () => {
    const pdf = await PDF.load(linearized);
    const prepared = await pdf.prepareSignature({ subFilter: "ETSI.CAdES.example" });

    expect(find(prepared.bytes, "/SubFilter /ETSI.CAdES.example")).not.toBe(-1);
  });

  it("adds a second signature after an embedded one", async () => {
    const first = (await prepare()).embed(blob);
    const second = await (await PDF.load(first)).prepareSignature({ fieldName: "Second" });

    expect(second.bytes.subarray(0, first.length)).toEqual(first);
  });
});

describe("sign() and /SigFlags", () => {
  async function loadForm(sigFlags?: number, xfa = false): Promise<Uint8Array> {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const dict = pdf.getOrCreateForm().acroForm().getDict();

    if (sigFlags !== undefined) {
      dict.set("SigFlags", PdfNumber.of(sigFlags));
    }

    if (xfa) {
      dict.set("XFA", new PdfArray([]));
    }

    return pdf.save();
  }

  async function signedSigFlags(
    input: Uint8Array,
    sigFlags?: "set" | "keep",
  ): Promise<number | undefined> {
    const { bytes } = await (await PDF.load(input)).sign({ signer: rsaSigner, sigFlags });
    const reloaded = await PDF.load(bytes);

    return reloaded.getOrCreateForm().acroForm().getDict().getNumber("SigFlags")?.value;
  }

  it("sets /SigFlags 3 by default", async () => {
    expect(await signedSigFlags(await loadForm())).toBe(3);
    expect(await signedSigFlags(await loadForm(0, true))).toBe(3);
  });

  it("keeps an absent /SigFlags on an XFA form", async () => {
    expect(await signedSigFlags(await loadForm(undefined, true), "keep")).toBeUndefined();
  });

  it("keeps a /SigFlags value without bit 1 on an XFA form", async () => {
    expect(await signedSigFlags(await loadForm(2, true), "keep")).toBe(2);
    expect(await signedSigFlags(await loadForm(0, true), "keep")).toBe(0);
  });

  it("still adds the signature field when it keeps /SigFlags", async () => {
    const { bytes } = await (
      await PDF.load(await loadForm(undefined, true))
    ).sign({ signer: rsaSigner, sigFlags: "keep" });

    expect(await new PinnedKeyVerifier([rsaSigner.certificate]).verify(bytes)).not.toBeNull();
    expect((await PDF.load(bytes)).getForm()?.getSignatureFields()).toHaveLength(1);
  });
});

describe("signing a certified document", () => {
  it("refuses a new signature at DocMDP level 1", async () => {
    const certified = await loadFixture("signatures", "certified-docmdp-p1.pdf");
    const pdf = await PDF.load(certified);

    await expect(pdf.sign({ signer: ecSigner })).rejects.toMatchObject({
      code: "DOCMDP_NO_CHANGES",
    });
    await expect(pdf.prepareSignature({ estimatedSize: 512 })).rejects.toMatchObject({
      code: "DOCMDP_NO_CHANGES",
    });
    expect(pdf.hasChanges()).toBe(false);
  });

  it("still adds a document timestamp at DocMDP level 1", async () => {
    const certified = await loadFixture("signatures", "certified-docmdp-p1.pdf");
    const pdf = await PDF.load(certified);
    const { tsa } = await createTsaChain();

    const { bytes } = await pdf.addTimestamp({ timestampAuthority: fakeTimestampAuthority(tsa) });

    expect(bytes.subarray(0, certified.length)).toEqual(certified);
    expect((await PDF.load(bytes)).getForm()?.getSignatureFields()).toHaveLength(2);
  });

  it("signs at DocMDP level 2, with no warning", async () => {
    const certified = await loadFixture("signatures", "certified-docmdp-p2.pdf");
    const pdf = await PDF.load(certified);

    const { bytes, warnings } = await pdf.sign({ signer: ecSigner });

    expect(warnings).toEqual([]);
    expect(bytes.subarray(0, certified.length)).toEqual(certified);
    expect(await new PinnedKeyVerifier([rsaSigner.certificate]).verify(bytes)).not.toBeNull();
    expect(await new PinnedKeyVerifier([ecSigner.certificate]).verify(bytes)).not.toBeNull();
  });
});
