import { toArrayBuffer } from "#src/helpers/buffer";
import { HttpTimestampAuthority } from "#src/signatures/timestamp";
import { fromBER } from "asn1js";
import * as pkijs from "pkijs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  createTsaChain,
  fakeRevocationProvider,
  fakeTimestampAuthority,
  fakeTsaFetch,
  issueCertificate,
  readOcspStatus,
  serialHex,
  type TestCertificate,
  type TsaChain,
} from "./test-pki";

function parseSignedData(token: Uint8Array): pkijs.SignedData {
  const contentInfo = new pkijs.ContentInfo({ schema: fromBER(toArrayBuffer(token)).result });

  return new pkijs.SignedData({ schema: contentInfo.content });
}

function readTstInfo(signedData: pkijs.SignedData): pkijs.TSTInfo {
  const eContent = signedData.encapContentInfo.eContent;

  if (!eContent) {
    throw new Error("token has no TSTInfo");
  }

  return new pkijs.TSTInfo({ schema: fromBER(eContent.getValue()).result });
}

// pkijs checks the TSTInfo imprint against the hash of `data`.
async function verifyToken(token: Uint8Array, chain: TsaChain, data: Uint8Array): Promise<boolean> {
  const signedData = parseSignedData(token);

  return signedData.verify({
    signer: 0,
    data: toArrayBuffer(data),
    trustedCerts: [chain.root.cert],
    checkChain: true,
  });
}

describe("test PKI", () => {
  let chain: TsaChain;
  let digest: Uint8Array;
  let sha512: Uint8Array;
  const data = new TextEncoder().encode("timestamped data");

  beforeAll(async () => {
    chain = await createTsaChain("Unit");
    digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    sha512 = new Uint8Array(await crypto.subtle.digest("SHA-512", data));
  });

  it("issues a chain that validates up to the root", async () => {
    const engine = new pkijs.CertificateChainValidationEngine({
      certs: [chain.tsa.cert, chain.ca.cert],
      trustedCerts: [chain.root.cert],
    });

    const result = await engine.verify();

    expect(result.result).toBe(true);
  });

  it("signs timestamp tokens that verify and carry the digest", async () => {
    const tsa = fakeTimestampAuthority(chain.tsa, [chain.tsa, chain.ca, chain.root]);

    const token = await tsa.timestamp(digest, "SHA-256");

    expect(await verifyToken(token, chain, data)).toBe(true);

    const tstInfo = readTstInfo(parseSignedData(token));

    expect(tstInfo.messageImprint.hashedMessage.valueBlock.valueHexView).toEqual(digest);
    expect(tstInfo.messageImprint.hashAlgorithm.algorithmId).toBe("2.16.840.1.101.3.4.2.1");
  });

  it("answers HttpTimestampAuthority requests and echoes the nonce", async () => {
    const tsa = new HttpTimestampAuthority("http://tsa.test/", {
      fetch: fakeTsaFetch(chain.tsa, [chain.tsa, chain.ca, chain.root]),
    });

    const token = await tsa.timestamp(sha512, "SHA-512");

    expect(await verifyToken(token, chain, data)).toBe(true);

    const tstInfo = readTstInfo(parseSignedData(token));

    expect(tstInfo.messageImprint.hashedMessage.valueBlock.valueHexView).toEqual(sha512);
    expect(tstInfo.messageImprint.hashAlgorithm.algorithmId).toBe("2.16.840.1.101.3.4.2.3");
    expect(tstInfo.nonce).toBeDefined();
  });

  describe("fakeRevocationProvider", () => {
    let signer: TestCertificate;

    beforeAll(async () => {
      signer = await issueCertificate("Unit Signer", { issuer: chain.ca });
    });

    it("returns a signed OCSP response saying the certificate is good", async () => {
      const provider = fakeRevocationProvider([chain.root, chain.ca]);

      const response = await provider.getOCSP!(signer.der, chain.ca.der);

      expect(response).not.toBeNull();
      expect(readOcspStatus(response!)).toEqual({
        serialNumber: serialHex(signer.cert.serialNumber),
        status: "good",
      });

      const ocsp = new pkijs.OCSPResponse({ schema: fromBER(toArrayBuffer(response!)).result });
      const basic = new pkijs.BasicOCSPResponse({
        schema: fromBER(ocsp.responseBytes!.response.valueBlock.valueHexView).result,
      });

      expect(await basic.verify({ trustedCerts: [chain.root.cert] })).toBe(true);
      expect(provider.ocspRequests).toEqual([signer.der]);
    });

    it("returns a CRL signed by the certificate's issuer", async () => {
      const provider = fakeRevocationProvider([chain.root, chain.ca]);

      const response = await provider.getCRL!(chain.root.der);

      expect(response).not.toBeNull();

      const crl = new pkijs.CertificateRevocationList({
        schema: fromBER(toArrayBuffer(response!)).result,
      });

      expect(await crl.verify({ issuerCertificate: chain.root.cert })).toBe(true);
      expect(crl.revokedCertificates ?? []).toHaveLength(0);
    });

    it("returns null for certificates from unknown issuers", async () => {
      const provider = fakeRevocationProvider([chain.root]);
      const stranger = await issueCertificate("Stranger");

      expect(await provider.getOCSP!(signer.der, chain.ca.der)).toBeNull();
      expect(await provider.getCRL!(stranger.der)).toBeNull();
    });
  });
});
