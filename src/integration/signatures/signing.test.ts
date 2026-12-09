/**
 * Integration tests for PDF digital signatures.
 *
 * These tests verify the complete signing flow, from loading a PDF to
 * producing a signed document. Timestamps and revocation data come from a
 * local test PKI (src/test-pki.ts); public-service runs are in *.e2e.ts.
 */

import { PDF } from "#src/api/pdf";
import { hexToBytes } from "#src/helpers/buffer";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfName } from "#src/objects/pdf-name";
import { PdfNumber } from "#src/objects/pdf-number";
import { PdfString } from "#src/objects/pdf-string";
import { getSignedAttributeOids } from "#src/signatures/formats/test-helpers";
import { OID_SIGNING_TIME } from "#src/signatures/oids";
import { P12Signer } from "#src/signatures/signers";
import { readOcspStatus, serialHex } from "#src/test-pki";
import { loadFixture, saveTestOutput } from "#src/test-utils";
import { beforeAll, describe, expect, it } from "vitest";

import {
  createIntegrationPki,
  type IntegrationPki,
  loadTestSigner,
  P12_FILES,
  readDss,
  readSignatureTimestamp,
} from "./test-helpers";

describe("signing integration", () => {
  describe("B-B signing (basic)", () => {
    it("signs a simple PDF document", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes, warnings } = await pdf.sign({
        signer,
        reason: "Integration test",
        location: "Test Suite",
      });

      // Should produce valid PDF
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");

      // Should have no warnings
      expect(warnings).toHaveLength(0);

      // Should contain signature dictionary
      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");
      expect(pdfStr).toContain("/Filter /Adobe.PPKLite");
      expect(pdfStr).toContain("/SubFilter /ETSI.CAdES.detached");

      // Save for manual inspection
      await saveTestOutput("signatures/signed-basic.pdf", bytes);
    });

    it("signs with PKCS7 format", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes, warnings } = await pdf.sign({
        signer,
        subFilter: "adbe.pkcs7.detached",
        reason: "PKCS7 test",
      });

      expect(warnings).toHaveLength(0);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/SubFilter /adbe.pkcs7.detached");

      await saveTestOutput("signatures/signed-pkcs7.pdf", bytes);
    });

    it("signs with custom field name", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({
        signer,
        fieldName: "MyCustomSignature",
      });

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/T (MyCustomSignature)");
    });

    it("includes metadata in signature", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const signingTime = new Date("2025-01-05T12:00:00Z");

      const { bytes } = await pdf.sign({
        signer,
        reason: "Approval",
        location: "New York",
        contactInfo: "test@example.com",
        signingTime,
      });

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Reason (Approval)");
      expect(pdfStr).toContain("/Location (New York)");
      expect(pdfStr).toContain("/ContactInfo (test@example.com)");
      expect(pdfStr).toContain("/M (D:20250105120000Z)");
    });

    it("escapes the metadata text once", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({
        signer,
        reason: "a (b) \\ c",
        location: "(x)",
        contactInfo: "(y)",
      });

      const pdfStr = new TextDecoder().decode(bytes);

      // The text `a (b) \ c` as a literal string: one backslash before each delimiter.
      expect(pdfStr).toContain("/Reason (a \\(b\\) \\\\ c)");
      expect(pdfStr).toContain("/Location (\\(x\\))");
      expect(pdfStr).toContain("/ContactInfo (\\(y\\))");
    });

    it("keeps the entries of an existing field that is its own widget", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);

      // A visible, empty signature field, as another tool prepares it.
      const dict = pdf.getOrCreateForm().createSignatureField("Prepared").getDict();

      dict.set("Type", PdfName.of("Annot"));
      dict.set("Subtype", PdfName.of("Widget"));
      dict.set("F", PdfNumber.of(4));
      dict.set(
        "Rect",
        new PdfArray([PdfNumber.of(10), PdfNumber.of(20), PdfNumber.of(110), PdfNumber.of(60)]),
      );

      const prepared = await PDF.load(await pdf.save());
      const signer = await loadTestSigner();
      const { bytes } = await prepared.sign({ signer, fieldName: "Prepared" });

      const field = (await PDF.load(bytes))
        .getForm()
        ?.getFields()
        .find(f => f.name === "Prepared")
        ?.getDict();

      expect(field?.has("V")).toBe(true);
      expect(field?.getNumber("F")?.value).toBe(4);
      expect(field?.getArray("Rect")?.at(2)).toEqual(PdfNumber.of(110));
      expect(field?.has("P")).toBe(false);
    });

    it("writes a PdfString text entry with no change", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      // UTF-16BE with a byte order mark: the text "é".
      const reason = new PdfString(new Uint8Array([0xfe, 0xff, 0x00, 0xe9]), "hex");
      const location = new PdfString(new TextEncoder().encode("a\\b"), "literal");
      const contactInfo = new PdfString(new TextEncoder().encode("c"), "hex");
      const { bytes } = await pdf.sign({ signer, reason, location, contactInfo });
      const text = new TextDecoder().decode(bytes);

      expect(text).toContain("/Reason <FEFF00E9>");
      expect(text).toContain("/Location (a\\\\b)");
      expect(text).toContain("/ContactInfo <63>");
    });

    it("forwards signingTime into the CMS for adbe.pkcs7.detached", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({
        signer,
        subFilter: "adbe.pkcs7.detached",
        signingTime: new Date("2025-01-05T12:00:00Z"),
      });

      const pdfStr = new TextDecoder().decode(bytes);
      const contentsHex = pdfStr.match(/\/Contents\s*<([0-9A-Fa-f]+)>/)?.[1] ?? "";

      expect(getSignedAttributeOids(hexToBytes(contentsHex))).toContain(OID_SIGNING_TIME);
    });
  });

  describe("B-T signing (with timestamp)", () => {
    let pki: IntegrationPki;

    beforeAll(async () => {
      pki = await createIntegrationPki();
    });

    it("signs with timestamp (B-T level)", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes, warnings } = await pdf.sign({
        signer,
        level: "B-T",
        timestampAuthority: pki.timestampAuthority,
        reason: "B-T test with timestamp",
      });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");
      expect(pdfStr).toContain("/SubFilter /ETSI.CAdES.detached");

      // The token timestamps the signature value.
      const { tstInfo, signatureValueHash } = await readSignatureTimestamp(bytes);

      expect(tstInfo.messageImprint.hashedMessage.valueBlock.valueHexView).toEqual(
        signatureValueHash,
      );

      await saveTestOutput("signatures/signed-b-t.pdf", bytes);
    });

    it("signs with ECDSA and timestamp", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.ecdsaP256);

      const { bytes, warnings } = await pdf.sign({
        signer,
        level: "B-T",
        timestampAuthority: pki.timestampAuthority,
        reason: "ECDSA B-T test",
      });

      expect(warnings).toHaveLength(0);

      const { tstInfo, signatureValueHash } = await readSignatureTimestamp(bytes);

      expect(tstInfo.messageImprint.hashedMessage.valueBlock.valueHexView).toEqual(
        signatureValueHash,
      );

      await saveTestOutput("signatures/signed-ecdsa-b-t.pdf", bytes);
    });
  });

  describe("B-LT signing (long-term validation)", () => {
    let pki: IntegrationPki;

    beforeAll(async () => {
      pki = await createIntegrationPki();
    });

    it("signs with timestamp and LTV data (B-LT level)", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);

      const { bytes, warnings } = await pdf.sign({
        signer: pki.signer,
        level: "B-LT",
        timestampAuthority: pki.timestampAuthority,
        revocationProvider: pki.revocationProvider,
        reason: "B-LT test with LTV",
      });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");
      expect(pdfStr).toContain("/SubFilter /ETSI.CAdES.detached");
      expect(pdfStr).toContain("/Type /DSS");

      const dss = await readDss(bytes);

      // One VRI entry for the signature, one for its timestamp token.
      expect(dss?.vriKeys).toHaveLength(2);

      // OCSP answers for each certificate that has an issuer: the signer and
      // the TSA (by the CA) and the CA (by the root). The root gets a CRL.
      const ocspStatuses = dss?.ocsps.map(readOcspStatus) ?? [];

      expect(ocspStatuses).toEqual(
        expect.arrayContaining([
          { serialNumber: serialHex(pki.signerCert.cert.serialNumber), status: "good" },
          { serialNumber: serialHex(pki.tsa.cert.serialNumber), status: "good" },
          { serialNumber: serialHex(pki.ca.cert.serialNumber), status: "good" },
        ]),
      );
      expect(dss?.crls).toHaveLength(1);

      await saveTestOutput("signatures/signed-b-lt.pdf", bytes);
    });

    it("includes the signer and TSA chains in DSS", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);

      const { bytes } = await pdf.sign({
        signer: pki.signer,
        level: "B-LT",
        timestampAuthority: pki.timestampAuthority,
        revocationProvider: pki.revocationProvider,
        reason: "B-LT TSA certs test",
      });

      const dss = await readDss(bytes);

      // Deduplicated: the CA and root are shared by both chains.
      expect(dss?.certs).toHaveLength(4);
      expect(dss?.certs).toEqual(
        expect.arrayContaining([pki.signerCert.der, pki.tsa.der, pki.ca.der, pki.root.der]),
      );

      await saveTestOutput("signatures/signed-b-lt-tsa-certs.pdf", bytes);
    });
  });

  describe("signed PDF structure", () => {
    it("creates valid incremental update", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({ signer });

      const pdfStr = new TextDecoder().decode(bytes);

      // Should have xref and trailer for incremental update
      expect(pdfStr).toContain("xref");
      expect(pdfStr).toContain("trailer");
      expect(pdfStr).toContain("/Prev");

      // Should end with %%EOF
      expect(pdfStr.trim()).toMatch(/%%EOF\s*$/);
    });

    it("preserves original content", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({ signer });

      // Original bytes should be preserved at the start
      const originalPrefix = bytes.slice(0, 100);
      const expectedPrefix = pdfBytes.slice(0, 100);

      expect(originalPrefix).toEqual(expectedPrefix);
    });

    it("has valid ByteRange", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({ signer });

      const pdfStr = new TextDecoder().decode(bytes);

      // Find ByteRange value
      const byteRangeMatch = pdfStr.match(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/);
      expect(byteRangeMatch).not.toBeNull();

      const [, offset1, length1, offset2, length2] = byteRangeMatch!.map(Number);

      // offset1 should be 0
      expect(offset1).toBe(0);

      // length1 + length2 should be less than total file size
      expect(length1 + length2).toBeLessThan(bytes.length);

      // offset2 should be after offset1 + length1
      expect(offset2).toBeGreaterThan(length1);

      // offset2 + length2 should equal file size
      expect(offset2 + length2).toBe(bytes.length);
    });

    it("has non-empty Contents", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({ signer });

      const pdfStr = new TextDecoder().decode(bytes);

      // Find Contents value - should have actual hex data, not just zeros
      const contentsMatch = pdfStr.match(/\/Contents\s*<([0-9A-Fa-f]+)>/);
      expect(contentsMatch).not.toBeNull();

      const contentsHex = contentsMatch![1];

      // Should not be all zeros
      expect(contentsHex).not.toMatch(/^0+$/);

      // Should have substantial length (CMS signature)
      expect(contentsHex.length).toBeGreaterThan(1000);
    });
  });

  describe("multiple signatures", () => {
    it("can add second signature to already-signed PDF", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");

      // First signature
      const pdf1 = await PDF.load(pdfBytes);
      const signer1 = await loadTestSigner();
      const { bytes: firstSigned } = await pdf1.sign({
        signer: signer1,
        fieldName: "Signature_1",
        reason: "First approval",
      });

      // Second signature
      const pdf2 = await PDF.load(firstSigned);
      const signer2 = await loadTestSigner();
      const { bytes: secondSigned } = await pdf2.sign({
        signer: signer2,
        fieldName: "Signature_2",
        reason: "Second approval",
      });

      // Should be larger than first signed version
      expect(secondSigned.length).toBeGreaterThan(firstSigned.length);

      const pdfStr = new TextDecoder().decode(secondSigned);

      // Should have both signatures
      expect(pdfStr).toContain("/T (Signature_1)");
      expect(pdfStr).toContain("/T (Signature_2)");

      // Should have multiple xref sections
      const xrefCount = (pdfStr.match(/^xref$/gm) || []).length;
      expect(xrefCount).toBeGreaterThanOrEqual(2);

      await saveTestOutput("signatures/signed-twice.pdf", secondSigned);
    });

    it("can add multiple signatures on same PDF instance (reload pattern)", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      // First signature - PDF is automatically reloaded after signing
      await pdf.sign({
        signer,
        fieldName: "Signature_1",
        reason: "First approval",
      });

      // Second signature on same instance - works because PDF was reloaded
      await pdf.sign({
        signer,
        fieldName: "Signature_2",
        reason: "Second approval",
      });

      // Get final bytes
      const finalBytes = await pdf.save();

      const pdfStr = new TextDecoder().decode(finalBytes);

      // Should have both signatures
      expect(pdfStr).toContain("/T (Signature_1)");
      expect(pdfStr).toContain("/T (Signature_2)");

      // Should have multiple xref sections (incremental updates)
      const xrefCount = (pdfStr.match(/^xref$/gm) || []).length;
      expect(xrefCount).toBeGreaterThanOrEqual(2);

      await saveTestOutput("signatures/signed-twice-same-instance.pdf", finalBytes);
    });
  });

  describe("signed PDF can be loaded", () => {
    it("signed PDF can be parsed again", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({ signer });

      // Should be able to load the signed PDF
      const signedPdf = await PDF.load(bytes);

      // Should have the same page count
      expect(signedPdf.getPageCount()).toBe(pdf.getPageCount());
    });

    it("signed PDF preserves page content", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      const { bytes } = await pdf.sign({ signer });

      const signedPdf = await PDF.load(bytes);
      const page = signedPdf.getPage(0);
      const originalPage = pdf.getPage(0);

      // Page should have same dimensions
      expect(page?.width).toBe(originalPage?.width);
      expect(page?.height).toBe(originalPage?.height);
    });
  });

  describe("P12 format compatibility", () => {
    it("loads AES-256-CBC encrypted P12", async () => {
      const signer = await loadTestSigner(P12_FILES.aes256);

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificate.length).toBeGreaterThan(0);
      expect(signer.keyType).toBe("RSA");
    });

    it("loads AES-128-CBC encrypted P12", async () => {
      const signer = await loadTestSigner(P12_FILES.aes128);

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificate.length).toBeGreaterThan(0);
      expect(signer.keyType).toBe("RSA");
    });

    it("loads Triple DES (3DES) encrypted P12", async () => {
      const signer = await loadTestSigner(P12_FILES.tripleDes);

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificate.length).toBeGreaterThan(0);
      expect(signer.keyType).toBe("RSA");
    });

    it("loads legacy RC2-40 encrypted P12", async () => {
      const signer = await loadTestSigner(P12_FILES.legacy);

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificate.length).toBeGreaterThan(0);
      expect(signer.keyType).toBe("RSA");
    });

    it("signs with AES-128 P12", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.aes128);

      const { bytes, warnings } = await pdf.sign({ signer });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");

      await saveTestOutput("signatures/signed-aes128.pdf", bytes);
    });

    it("signs with Triple DES P12", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.tripleDes);

      const { bytes, warnings } = await pdf.sign({ signer });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");

      await saveTestOutput("signatures/signed-3des.pdf", bytes);
    });

    it("signs with legacy RC2 P12", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.legacy);

      const { bytes, warnings } = await pdf.sign({ signer });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");

      await saveTestOutput("signatures/signed-rc2.pdf", bytes);
    });
  });

  describe("ECDSA signatures", () => {
    it("loads ECDSA P-256 certificate", async () => {
      const signer = await loadTestSigner(P12_FILES.ecdsaP256);

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificate.length).toBeGreaterThan(0);
      expect(signer.keyType).toBe("EC");
      expect(signer.signatureAlgorithm).toBe("ECDSA");
    });

    it("loads ECDSA P-384 certificate", async () => {
      const signer = await loadTestSigner(P12_FILES.ecdsaP384);

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificate.length).toBeGreaterThan(0);
      expect(signer.keyType).toBe("EC");
      expect(signer.signatureAlgorithm).toBe("ECDSA");
    });

    it("signs with ECDSA P-256 key", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.ecdsaP256);

      const { bytes, warnings } = await pdf.sign({
        signer,
        reason: "ECDSA P-256 test",
      });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");
      expect(pdfStr).toContain("/SubFilter /ETSI.CAdES.detached");

      await saveTestOutput("signatures/signed-ecdsa-p256.pdf", bytes);
    });

    it("signs with ECDSA P-384 key", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.ecdsaP384);

      const { bytes, warnings } = await pdf.sign({
        signer,
        reason: "ECDSA P-384 test",
      });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/Type /Sig");

      await saveTestOutput("signatures/signed-ecdsa-p384.pdf", bytes);
    });

    it("signs with ECDSA using PKCS7 format", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner(P12_FILES.ecdsaP256);

      const { bytes, warnings } = await pdf.sign({
        signer,
        subFilter: "adbe.pkcs7.detached",
      });

      expect(warnings).toHaveLength(0);

      const pdfStr = new TextDecoder().decode(bytes);
      expect(pdfStr).toContain("/SubFilter /adbe.pkcs7.detached");
    });

    it("handles buildChain with self-signed ECDSA cert", async () => {
      const p12Bytes = await loadFixture("certificates", P12_FILES.ecdsaP256);

      // Self-signed cert has no AIA URLs, so buildChain should gracefully handle this
      const signer = await P12Signer.create(p12Bytes, "test123", { buildChain: true });

      expect(signer.certificate).toBeInstanceOf(Uint8Array);
      expect(signer.certificateChain).toHaveLength(0); // Self-signed has no chain

      // Should still sign successfully
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);

      const { bytes, warnings } = await pdf.sign({
        signer,
        reason: "Self-signed ECDSA with buildChain",
      });

      expect(warnings).toHaveLength(0);
      expect(bytes.length).toBeGreaterThan(pdfBytes.length);

      await saveTestOutput("signatures/signed-ecdsa-p256-buildchain.pdf", bytes);
    });
  });

  describe("scenarios", () => {
    it("signs example-filled-in.pdf", async () => {
      const pdfBytes = await loadFixture("scenarios", "example-filled-in.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      // Flatten all interactive content to prevent hidden content attacks
      pdf.flattenAll();

      await pdf.reload(await pdf.save());

      const { bytes } = await pdf.sign({ signer });

      await saveTestOutput("signatures/scenarios/example-filled-in.pdf", bytes);
    });
  });

  describe("error handling", () => {
    it("throws on invalid P12 password", async () => {
      const p12Bytes = await loadFixture("certificates", "test-signer-aes256.p12");

      await expect(P12Signer.create(p12Bytes, "wrongpassword")).rejects.toThrow();
    });

    it("throws on PAdES level with PKCS7 format", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      await expect(
        pdf.sign({
          signer,
          level: "B-B",
          subFilter: "adbe.pkcs7.detached",
        }),
      ).rejects.toThrow(/PAdES levels require/);
    });

    it("throws on B-T level without timestamp authority", async () => {
      const pdfBytes = await loadFixture("basic", "rot0.pdf");
      const pdf = await PDF.load(pdfBytes);
      const signer = await loadTestSigner();

      await expect(
        pdf.sign({
          signer,
          level: "B-T",
        }),
      ).rejects.toThrow(/timestampAuthority/);
    });
  });
});
