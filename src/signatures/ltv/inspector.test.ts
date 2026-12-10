/**
 * Tests for archival document timestamp chain expiry.
 *
 * Uses the local test PKI and a fake TSA, so no network access is needed.
 */

import { PDF } from "#src/api/pdf";
import { PdfString } from "#src/objects/pdf-string";
import { DSSBuilder } from "#src/signatures/ltv/dss-builder";
import { CryptoKeySigner } from "#src/signatures/signers/crypto-key";
import type { RevocationProvider } from "#src/signatures/types";
import { createTsaChain, fakeTimestampAuthority, issueCertificate } from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import { describe, expect, it } from "vitest";

import { LtvInspector } from "./inspector";

const noRevocation: RevocationProvider = {
  getOCSP: async () => null,
  getCRL: async () => null,
};

/**
 * Write `certificates` into the catalog /DSS /Certs and reload.
 */
async function withDssCerts(pdf: PDF, certificates: Uint8Array[]): Promise<PDF> {
  const builder = await DSSBuilder.fromCatalog(pdf.getCatalog(), pdf.context.registry);

  await builder.addLtvData({
    cmsBytes: new Uint8Array([0x30, 0x00]),
    certificates,
    ocspResponses: [],
    crls: [],
    embeddedTimestamps: [],
    timestamp: new Date(),
    warnings: [],
  });

  pdf.getCatalog().set("DSS", builder.build());

  return PDF.load(await pdf.save({ incremental: true }));
}

async function loadBasic(): Promise<PDF> {
  return PDF.load(await loadFixture("basic", "rot0.pdf"));
}

describe("LtvInspector.archivalTimestampExpiry", () => {
  it("returns null without a document timestamp", async () => {
    const pdf = await loadBasic();

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toBeNull();
  });

  it("returns null when only regular signatures exist", async () => {
    const pdf = await loadBasic();
    const signerCert = await issueCertificate("Signer", { notAfter: "2031-01-01T00:00:00Z" });

    await pdf.sign({
      signer: new CryptoKeySigner(signerCert.keys.privateKey, signerCert.der, "EC", "ECDSA"),
    });

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toBeNull();
  });

  it("returns null when the timestamp token cannot be read", async () => {
    const pdf = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2045-01-01T00:00:00Z",
      ca: "2033-06-01T00:00:00Z",
      tsa: "2036-01-01T00:00:00Z",
    });

    await pdf.addTimestamp({ timestampAuthority: fakeTimestampAuthority(chain.tsa, [chain.tsa]) });

    // addTimestamp rejects an unreadable token, so corrupt it afterwards.
    for (const field of pdf.getForm()?.getSignatureFields() ?? []) {
      field.getSignatureDict()?.set("Contents", PdfString.fromBytes(new Uint8Array([1, 2, 3, 4])));
    }

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toBeNull();
  });

  it("returns the earliest notAfter of a B-LTA chain", async () => {
    const pdf = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2045-01-01T00:00:00Z",
      ca: "2033-06-01T00:00:00Z",
      tsa: "2036-01-01T00:00:00Z",
    });
    const signerCert = await issueCertificate("Signer", { notAfter: "2027-01-01T00:00:00Z" });

    await pdf.sign({
      signer: new CryptoKeySigner(signerCert.keys.privateKey, signerCert.der, "EC", "ECDSA"),
      level: "B-LTA",
      timestampAuthority: fakeTimestampAuthority(chain.tsa, [chain.tsa, chain.ca, chain.root]),
      revocationProvider: noRevocation,
    });

    // The signer's own certificate expires first but is not in the timestamp chain.
    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2033-06-01T00:00:00Z"),
    );
  });

  it("walks issuers from the DSS and ignores unrelated DSS certificates", async () => {
    let pdf = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2045-01-01T00:00:00Z",
      ca: "2033-06-01T00:00:00Z",
      tsa: "2036-01-01T00:00:00Z",
    });
    const unrelated = await issueCertificate("Unrelated", { notAfter: "2026-01-01T00:00:00Z" });

    await pdf.addTimestamp({ timestampAuthority: fakeTimestampAuthority(chain.tsa, [chain.tsa]) });

    // Only the TSA certificate is in the token: the CA is unknown yet.
    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2036-01-01T00:00:00Z"),
    );

    pdf = await withDssCerts(pdf, [chain.ca.der, chain.root.der, unrelated.der]);

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2033-06-01T00:00:00Z"),
    );
  });

  it("keeps both certificates of a cross-signed root", async () => {
    let pdf = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2045-01-01T00:00:00Z",
      ca: "2040-01-01T00:00:00Z",
      tsa: "2038-01-01T00:00:00Z",
    });
    const oldRoot = await issueCertificate("Old Root", { notAfter: "2049-01-01T00:00:00Z" });
    // Same subject and key as the root, issued by the old root.
    const crossSigned = await issueCertificate("Acme Root", {
      notAfter: "2030-03-01T00:00:00Z",
      issuer: oldRoot,
      keys: chain.root.keys,
    });

    await pdf.addTimestamp({
      timestampAuthority: fakeTimestampAuthority(chain.tsa, [chain.tsa, chain.ca]),
    });

    pdf = await withDssCerts(pdf, [chain.root.der, crossSigned.der, oldRoot.der]);

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2030-03-01T00:00:00Z"),
    );
  });

  it("uses the chain of the newest document timestamp", async () => {
    const pdf = await loadBasic();
    const first = await createTsaChain("First", {
      root: "2045-01-01T00:00:00Z",
      ca: "2029-01-01T00:00:00Z",
      tsa: "2029-06-01T00:00:00Z",
    });
    const second = await createTsaChain("Second", {
      root: "2045-01-01T00:00:00Z",
      ca: "2041-01-01T00:00:00Z",
      tsa: "2037-02-01T00:00:00Z",
    });

    await pdf.addTimestamp({
      timestampAuthority: fakeTimestampAuthority(first.tsa, [first.tsa, first.ca, first.root]),
      longTermValidation: true,
      revocationProvider: noRevocation,
    });

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2029-01-01T00:00:00Z"),
    );

    await pdf.addTimestamp({
      timestampAuthority: fakeTimestampAuthority(second.tsa, [second.tsa, second.ca, second.root]),
      longTermValidation: true,
      revocationProvider: noRevocation,
    });

    // The DSS still holds the first chain; only the newest token's chain counts.
    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2037-02-01T00:00:00Z"),
    );
  });

  it("skips unreadable DSS certificates", async () => {
    let pdf = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2032-01-01T00:00:00Z",
      ca: "2040-01-01T00:00:00Z",
      tsa: "2038-01-01T00:00:00Z",
    });

    await pdf.addTimestamp({ timestampAuthority: fakeTimestampAuthority(chain.tsa, [chain.tsa]) });

    pdf = await withDssCerts(pdf, [new Uint8Array([0xde, 0xad]), chain.ca.der, chain.root.der]);

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2032-01-01T00:00:00Z"),
    );
  });

  it("does not modify the document", async () => {
    const source = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2045-01-01T00:00:00Z",
      ca: "2033-06-01T00:00:00Z",
      tsa: "2036-01-01T00:00:00Z",
    });

    const { bytes } = await source.addTimestamp({
      timestampAuthority: fakeTimestampAuthority(chain.tsa, [chain.tsa, chain.ca, chain.root]),
      longTermValidation: true,
      revocationProvider: noRevocation,
    });

    const pdf = await PDF.load(bytes);

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2033-06-01T00:00:00Z"),
    );
    expect(await pdf.save({ incremental: true })).toEqual(bytes);
  });
});
