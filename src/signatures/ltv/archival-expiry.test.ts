/**
 * Tests for archival document timestamp chain expiry.
 *
 * Builds a local PKI and a mock TSA, so no network access is needed.
 */

import { PDF } from "#src/api/pdf";
import { DSSBuilder } from "#src/signatures/ltv/dss-builder";
import { LtvInspector } from "#src/signatures/ltv/inspector";
import { CryptoKeySigner } from "#src/signatures/signers/crypto-key";
import type { RevocationProvider, TimestampAuthority } from "#src/signatures/types";
import { loadFixture } from "#src/test-utils";
import { Integer, OctetString, Utf8String } from "asn1js";
import * as pkijs from "pkijs";
import { describe, expect, it } from "vitest";

const OID_SHA256 = "2.16.840.1.101.3.4.2.1";
const OID_TST_INFO = "1.2.840.113549.1.9.16.1.4";
const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";

interface Issued {
  cert: pkijs.Certificate;
  der: Uint8Array;
  keys: CryptoKeyPair;
}

let serial = 1;

async function generateKeys(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
}

function name(cn: string): pkijs.RelativeDistinguishedNames {
  return new pkijs.RelativeDistinguishedNames({
    typesAndValues: [
      new pkijs.AttributeTypeAndValue({ type: "2.5.4.3", value: new Utf8String({ value: cn }) }),
    ],
  });
}

/**
 * Issue a certificate for `subject`, signed by `issuer` (self-signed when omitted).
 */
async function issue(
  subject: string,
  notAfter: string,
  issuer?: { cn: string; keys: CryptoKeyPair },
  keys?: CryptoKeyPair,
): Promise<Issued> {
  const subjectKeys = keys ?? (await generateKeys());
  const signerKeys = issuer?.keys ?? subjectKeys;
  const cert = new pkijs.Certificate();

  cert.version = 2;
  cert.serialNumber = new Integer({ value: serial++ });
  cert.subject = name(subject);
  cert.issuer = name(issuer?.cn ?? subject);
  cert.notBefore.value = new Date("2020-01-01T00:00:00Z");
  cert.notAfter.value = new Date(notAfter);

  await cert.subjectPublicKeyInfo.importKey(subjectKeys.publicKey);
  await cert.sign(signerKeys.privateKey, "SHA-256");

  return { cert, der: new Uint8Array(cert.toSchema().toBER(false)), keys: subjectKeys };
}

/**
 * A TSA that signs an RFC 3161 TSTInfo with `tsa` and embeds `certificates`.
 */
function mockTsa(tsa: Issued, certificates: Issued[]): TimestampAuthority {
  return {
    async timestamp(digest) {
      const tstInfo = new pkijs.TSTInfo({
        version: 1,
        policy: "1.2.3.4",
        messageImprint: new pkijs.MessageImprint({
          hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OID_SHA256 }),
          hashedMessage: new OctetString({ valueHex: digest.slice().buffer }),
        }),
        serialNumber: new Integer({ value: serial++ }),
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
              issuer: tsa.cert.issuer,
              serialNumber: tsa.cert.serialNumber,
            }),
          }),
        ],
        certificates: certificates.map(c => c.cert),
      });

      await signedData.sign(tsa.keys.privateKey, 0, "SHA-256");

      const contentInfo = new pkijs.ContentInfo({
        contentType: OID_SIGNED_DATA,
        content: signedData.toSchema(true),
      });

      return new Uint8Array(contentInfo.toSchema().toBER(false));
    },
  };
}

const noRevocation: RevocationProvider = {
  getOCSP: async () => null,
  getCRL: async () => null,
};

/**
 * A root, an intermediate and a TSA leaf with distinct expiries.
 */
async function createTsaChain(prefix: string, dates: { root: string; ca: string; tsa: string }) {
  const root = await issue(`${prefix} Root`, dates.root);
  const ca = await issue(`${prefix} CA`, dates.ca, { cn: `${prefix} Root`, keys: root.keys });
  const tsa = await issue(`${prefix} TSA`, dates.tsa, { cn: `${prefix} CA`, keys: ca.keys });

  return { root, ca, tsa };
}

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
    const signerCert = await issue("Signer", "2031-01-01T00:00:00Z");

    await pdf.sign({
      signer: new CryptoKeySigner(signerCert.keys.privateKey, signerCert.der, "EC", "ECDSA"),
    });

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toBeNull();
  });

  it("returns null when the timestamp token cannot be read", async () => {
    const pdf = await loadBasic();
    const garbage: TimestampAuthority = { timestamp: async () => new Uint8Array([1, 2, 3, 4]) };

    await pdf.addTimestamp({ timestampAuthority: garbage });

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toBeNull();
  });

  it("returns the earliest notAfter of a B-LTA chain", async () => {
    const pdf = await loadBasic();
    const chain = await createTsaChain("Acme", {
      root: "2045-01-01T00:00:00Z",
      ca: "2033-06-01T00:00:00Z",
      tsa: "2036-01-01T00:00:00Z",
    });
    const signerCert = await issue("Signer", "2027-01-01T00:00:00Z");

    await pdf.sign({
      signer: new CryptoKeySigner(signerCert.keys.privateKey, signerCert.der, "EC", "ECDSA"),
      level: "B-LTA",
      timestampAuthority: mockTsa(chain.tsa, [chain.tsa, chain.ca, chain.root]),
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
    const unrelated = await issue("Unrelated", "2026-01-01T00:00:00Z");

    await pdf.addTimestamp({ timestampAuthority: mockTsa(chain.tsa, [chain.tsa]) });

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
    const oldRoot = await issue("Old Root", "2049-01-01T00:00:00Z");
    // Same subject and key as the root, issued by the old root.
    const crossSigned = await issue(
      "Acme Root",
      "2030-03-01T00:00:00Z",
      { cn: "Old Root", keys: oldRoot.keys },
      chain.root.keys,
    );

    await pdf.addTimestamp({ timestampAuthority: mockTsa(chain.tsa, [chain.tsa, chain.ca]) });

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
      timestampAuthority: mockTsa(first.tsa, [first.tsa, first.ca, first.root]),
      longTermValidation: true,
      revocationProvider: noRevocation,
    });

    expect(new LtvInspector(pdf).archivalTimestampExpiry()).toEqual(
      new Date("2029-01-01T00:00:00Z"),
    );

    await pdf.addTimestamp({
      timestampAuthority: mockTsa(second.tsa, [second.tsa, second.ca, second.root]),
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

    await pdf.addTimestamp({ timestampAuthority: mockTsa(chain.tsa, [chain.tsa]) });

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
      timestampAuthority: mockTsa(chain.tsa, [chain.tsa, chain.ca, chain.root]),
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
