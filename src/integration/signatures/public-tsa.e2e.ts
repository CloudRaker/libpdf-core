/**
 * End-to-end signing against a public RFC 3161 timestamp authority, with
 * OCSP and CRL data fetched from the TSA's real CA.
 *
 * Run with `bun run test:e2e`. Not part of `test:run`: it needs the network
 * and fails when the public services are down.
 */

import { PDF } from "#src/api/pdf";
import { HttpTimestampAuthority } from "#src/signatures/timestamp";
import { loadFixture } from "#src/test-utils";
import { describe, expect, it } from "vitest";

import { loadTestSigner, readDss, readSignatureTimestamp } from "./test-helpers";

/** Forwards each request to one of several public timestamp authorities. */
const PUBLIC_TSA_URL = "https://rfc3161.ai.moda/any";

const MINUTE = 60 * 1000;

describe("public timestamp authority", () => {
  const tsa = new HttpTimestampAuthority(PUBLIC_TSA_URL);

  it("timestamps a B-T signature", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const before = Date.now();

    const { bytes, warnings } = await pdf.sign({
      signer: await loadTestSigner(),
      level: "B-T",
      timestampAuthority: tsa,
    });

    expect(warnings).toHaveLength(0);

    const { tstInfo, signatureValueHash } = await readSignatureTimestamp(bytes);

    expect(tstInfo.messageImprint.hashedMessage.valueBlock.valueHexView).toEqual(
      signatureValueHash,
    );
    expect(tstInfo.genTime.getTime()).toBeGreaterThan(before - 5 * MINUTE);
    expect(tstInfo.genTime.getTime()).toBeLessThan(Date.now() + 5 * MINUTE);
  });

  it("embeds the TSA chain and its revocation data at B-LT", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
    const signer = await loadTestSigner();

    const { bytes } = await pdf.sign({ signer, level: "B-LT", timestampAuthority: tsa });

    const dss = await readDss(bytes);

    // The self-signed test signer has no revocation data: every OCSP response
    // and CRL comes from the TSA's CA, over the network.
    expect(dss?.vriKeys).toHaveLength(2);
    expect(dss?.certs.length).toBeGreaterThan(1);
    expect((dss?.ocsps.length ?? 0) + (dss?.crls.length ?? 0)).toBeGreaterThan(0);
  });

  it("seals a signed document with an archival timestamp (B-LTA)", async () => {
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

    await pdf.sign({ signer: await loadTestSigner(), level: "B-T", timestampAuthority: tsa });

    const { bytes, signatureCount } = await pdf.addArchivalData({ timestampAuthority: tsa });

    expect(signatureCount).toBe(1);

    const pdfStr = new TextDecoder().decode(bytes);

    expect(pdfStr).toContain("/Type /DocTimeStamp");
    expect(pdfStr).toContain("/SubFilter /ETSI.RFC3161");

    const dss = await readDss(bytes);

    // Signature, its timestamp token and the document timestamp.
    expect(dss?.vriKeys).toHaveLength(3);
    expect((dss?.ocsps.length ?? 0) + (dss?.crls.length ?? 0)).toBeGreaterThan(0);
  });
});
