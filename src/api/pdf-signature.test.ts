import { PDF } from "#src/api/pdf";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfNumber } from "#src/objects/pdf-number";
import { PKCS7DetachedBuilder } from "#src/signatures/formats/pkcs7-detached";
import { embedSignature } from "#src/signatures/prepared";
import { P12Signer } from "#src/signatures/signers";
import { PlaceholderError } from "#src/signatures/types";
import { hashData } from "#src/signatures/utils";
import { PinnedKeyVerifier } from "#src/signatures/verifiers";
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

describe("sign() with a cms callback", () => {
  const buildCms = async (signedBytes: Uint8Array) =>
    (
      await new PKCS7DetachedBuilder().create({
        signer: rsaSigner,
        documentHash: await hashData(signedBytes, "SHA-256"),
        digestAlgorithm: "SHA-256",
        signingTime: new Date(),
      })
    ).toDER();

  it("passes the covered bytes and produces a verifiable signature", async () => {
    let received: Uint8Array | undefined;
    const { bytes } = await (
      await PDF.load(linearized)
    ).sign({
      fieldName: "Approval",
      subFilter: "adbe.pkcs7.detached",
      estimatedSize: 8192,
      signingTime: new Date(),
      cms: signedBytes => {
        received = signedBytes;

        return buildCms(signedBytes);
      },
    });

    expect(received).toBeDefined();
    expect(bytes.subarray(0, linearized.length)).toEqual(linearized);
    expect(await new PinnedKeyVerifier([rsaSigner.certificate]).verify(bytes)).not.toBeNull();
    expect((await PDF.load(bytes)).getForm()?.getSignatureFields()).toHaveLength(1);
  });

  it("receives exactly the covered bytes", async () => {
    let received: Uint8Array | undefined;
    const { bytes } = await (
      await PDF.load(linearized)
    ).sign({
      estimatedSize: 512,
      cms: signedBytes => {
        received = signedBytes;

        return new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]);
      },
    });
    const text = new TextDecoder("latin1").decode(bytes);
    const [, , l1, o2, l2] = /\/ByteRange\s*\[(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/
      .exec(text)!
      .map(Number);
    const expected = new Uint8Array([...bytes.subarray(0, l1), ...bytes.subarray(o2, o2 + l2)]);

    expect(received).toEqual(expected);
  });

  it("accepts an unknown subFilter", async () => {
    const { bytes } = await (
      await PDF.load(linearized)
    ).sign({ subFilter: "vendor.pq.detached", estimatedSize: 512, cms: () => new Uint8Array(3) });

    expect(new TextDecoder("latin1").decode(bytes)).toContain("/vendor.pq.detached");
  });

  it("throws PlaceholderError when the CMS is too large", async () => {
    await expect(
      (await PDF.load(linearized)).sign({ estimatedSize: 16, cms: () => new Uint8Array(17) }),
    ).rejects.toThrow(PlaceholderError);
  });

  it("rejects signer and cms together", async () => {
    const pdf = await PDF.load(linearized);

    // @ts-expect-error signer and cms exclude each other
    const call = pdf.sign({ signer: rsaSigner, cms: buildCms });

    await expect(call).rejects.toThrow(/cannot be used with a cms callback/);
  });

  it("rejects options that need the library's CMS", async () => {
    const pdf = await PDF.load(linearized);

    // @ts-expect-error digestAlgorithm needs the library's CMS
    const call = pdf.sign({ cms: buildCms, digestAlgorithm: "SHA-512" });

    await expect(call).rejects.toThrow(/digestAlgorithm/);
  });

  it("throws on an unknown subFilter with a signer, before it changes the instance", async () => {
    const pdf = await PDF.load(linearized);

    // @ts-expect-error a signer supports the two known subFilters only
    const call = pdf.sign({ signer: rsaSigner, subFilter: "vendor.pq.detached" });

    await expect(call).rejects.toThrow(/Unknown subFilter/);
    expect(pdf.getForm()?.getSignatureFields() ?? []).toHaveLength(0);
  });

  it("keeps /SigFlags with sigFlags keep", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const dict = pdf.getOrCreateForm().acroForm().getDict();

    dict.set("XFA", new PdfArray([]));

    const { bytes } = await (
      await PDF.load(await pdf.save())
    ).sign({ sigFlags: "keep", cms: buildCms });
    const reloaded = await PDF.load(bytes);

    expect(reloaded.getOrCreateForm().acroForm().getDict().getNumber("SigFlags")).toBeUndefined();
    expect(await new PinnedKeyVerifier([rsaSigner.certificate]).verify(bytes)).not.toBeNull();
  });
});
