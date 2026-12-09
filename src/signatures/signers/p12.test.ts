/**
 * Tests for P12Signer with files that carry no password.
 *
 * A key kept in a secret store needs no second secret, so the file is
 * exported with an empty password.
 */

import { describe, expect, it } from "vitest";

import { PDF } from "../../api/pdf";
import { loadFixture } from "../../test-utils";
import { P12Signer } from "./p12";

describe("P12Signer without a password", () => {
  // openssl pkcs12 -export -passout pass:
  it("opens a file encrypted with an empty password and signs", async () => {
    const p12Bytes = await loadFixture("certificates", "test-signer-ec-p256-empty-password.p12");
    const signer = await P12Signer.create(p12Bytes);

    expect(signer.keyType).toBe("EC");

    const pdfBytes = await loadFixture("basic", "rot0.pdf");
    const pdf = await PDF.load(pdfBytes);
    const { bytes } = await pdf.sign({ signer });

    expect(bytes.length).toBeGreaterThan(pdfBytes.length);
  });

  it("treats an explicit empty string the same as no password", async () => {
    const p12Bytes = await loadFixture("certificates", "test-signer-ec-p256-empty-password.p12");
    const signer = await P12Signer.create(p12Bytes, "");

    expect(signer.keyType).toBe("EC");
  });

  it("still rejects a wrong password", async () => {
    const p12Bytes = await loadFixture("certificates", "test-signer-ec-p256-empty-password.p12");

    await expect(P12Signer.create(p12Bytes, "wrong")).rejects.toThrow();
  });
});
