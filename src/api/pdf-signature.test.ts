import { PDF } from "#src/api/pdf";
import { P12Signer } from "#src/signatures/signers";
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
