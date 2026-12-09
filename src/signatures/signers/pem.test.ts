/**
 * Tests for PemSigner.create.
 *
 * Keys and self-signed certificates are generated at test time.
 */

import { derToPem } from "#src/helpers/pem.ts";
import { fromBER } from "asn1js";
import * as pkijs from "pkijs";
import { describe, expect, it } from "vitest";

import { PDF } from "../../api/pdf";
import { hexToBytes, toArrayBuffer } from "../../helpers/buffer";
import { createSelfSignedCertificate, loadFixture } from "../../test-utils";
import { SignerError } from "../types";
import { PemSigner } from "./pem";

const KEY_PARAMS = {
  "ec-p256": { name: "ECDSA", namedCurve: "P-256" },
  "ec-p384": { name: "ECDSA", namedCurve: "P-384" },
  "ec-p521": { name: "ECDSA", namedCurve: "P-521" },
  "rsa-2048": {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
};

type PemName = keyof typeof KEY_PARAMS;

const pairs = new Map<PemName, Promise<[string, string]>>();

/** A PKCS#8 key PEM and its self-signed certificate PEM, generated once per run. */
function loadPair(name: PemName): Promise<[string, string]> {
  let pair = pairs.get(name);

  if (!pair) {
    pair = generatePair(name);
    pairs.set(name, pair);
  }

  return pair;
}

async function generatePair(name: PemName): Promise<[string, string]> {
  const keyPair = await crypto.subtle.generateKey(KEY_PARAMS[name], true, ["sign", "verify"]);
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);

  return [
    derToPem(new Uint8Array(pkcs8), "PRIVATE KEY"),
    derToPem(await createSelfSignedCertificate(keyPair), "CERTIFICATE"),
  ];
}

async function loadPem(name: PemName, part: "key" | "cert"): Promise<string> {
  const [key, cert] = await loadPair(name);

  return part === "key" ? key : cert;
}

/**
 * Extract the CMS blob and the bytes it covers from the last signature in a PDF.
 */
function extractSignature(pdfBytes: Uint8Array): { cms: Uint8Array; signedBytes: Uint8Array } {
  // One char per byte so string offsets equal byte offsets
  const text = Array.from(pdfBytes, byte => String.fromCharCode(byte)).join("");
  const matches = [...text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)];
  const last = matches.at(-1);

  if (!last) {
    throw new Error("No /ByteRange found");
  }

  const [a, b, c, d] = last.slice(1, 5).map(Number);
  const signedBytes = new Uint8Array(b + d);
  signedBytes.set(pdfBytes.subarray(a, a + b), 0);
  signedBytes.set(pdfBytes.subarray(c, c + d), b);

  // Contents is the zero-padded hex string between the two ranges; BER parsing
  // stops at the end of the CMS and ignores the padding.
  const cms = hexToBytes(text.slice(a + b + 1, c - 1));

  return { cms, signedBytes };
}

async function verifyCms(
  cms: Uint8Array,
  signedBytes: Uint8Array,
): Promise<{ verified: boolean; signerCert: Uint8Array }> {
  const asn1 = fromBER(toArrayBuffer(cms));
  const contentInfo = new pkijs.ContentInfo({ schema: asn1.result });
  const signedData = new pkijs.SignedData({ schema: contentInfo.content });

  const verified = await signedData.verify({
    signer: 0,
    data: toArrayBuffer(signedBytes),
    checkChain: false,
  });

  const cert = signedData.certificates?.[0];

  if (!(cert instanceof pkijs.Certificate)) {
    throw new Error("CMS has no signer certificate");
  }

  return { verified, signerCert: new Uint8Array(cert.toSchema().toBER(false)) };
}

async function signAndVerify(signer: PemSigner) {
  const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
  const { bytes } = await pdf.sign({ signer, level: "B-B" });
  const { cms, signedBytes } = extractSignature(bytes);

  return verifyCms(cms, signedBytes);
}

describe("PemSigner.create", () => {
  describe("key types", () => {
    it("creates an ECDSA signer from a P-256 key and signs a verifiable PDF", async () => {
      const signer = await PemSigner.create(...(await loadPair("ec-p256")));

      expect(signer.keyType).toBe("EC");
      expect(signer.signatureAlgorithm).toBe("ECDSA");
      expect(signer.certificateChain).toEqual([]);

      const { verified, signerCert } = await signAndVerify(signer);

      expect(verified).toBe(true);
      expect(signerCert).toEqual(signer.certificate);
    });

    it("creates an ECDSA signer from a P-384 key and signs a verifiable PDF", async () => {
      const signer = await PemSigner.create(...(await loadPair("ec-p384")));

      expect(signer.keyType).toBe("EC");

      const { verified } = await signAndVerify(signer);

      expect(verified).toBe(true);
    });

    it("creates an ECDSA signer from a P-521 key and signs a verifiable PDF", async () => {
      const signer = await PemSigner.create(...(await loadPair("ec-p521")));

      const { verified } = await signAndVerify(signer);

      expect(verified).toBe(true);
    });

    it("creates an RSA signer and signs a verifiable PDF", async () => {
      const signer = await PemSigner.create(...(await loadPair("rsa-2048")));

      expect(signer.keyType).toBe("RSA");
      expect(signer.signatureAlgorithm).toBe("RSASSA-PKCS1-v1_5");

      const { verified, signerCert } = await signAndVerify(signer);

      expect(verified).toBe(true);
      expect(signerCert).toEqual(signer.certificate);
    });

    it("fails verification when the signed bytes change", async () => {
      const signer = await PemSigner.create(...(await loadPair("rsa-2048")));
      const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
      const { bytes } = await pdf.sign({ signer, level: "B-B" });
      const { cms, signedBytes } = extractSignature(bytes);

      signedBytes[10] ^= 0xff;

      await expect(verifyCms(cms, signedBytes)).rejects.toThrow(/Message digest doesn't match/);
    });
  });

  describe("PEM input", () => {
    it("accepts CRLF line endings and surrounding whitespace", async () => {
      const [key, cert] = await loadPair("ec-p256");
      const crlf = (pem: string) => `\r\n  ${pem.replace(/\n/g, "\r\n")}  \r\n`;

      const signer = await PemSigner.create(crlf(key), crlf(cert));

      expect(signer.keyType).toBe("EC");
    });

    it("treats extra certificates as the chain", async () => {
      const [key, cert] = await loadPair("ec-p256");
      const other = await loadPem("rsa-2048", "cert");

      const signer = await PemSigner.create(key, `${cert}${other}`);

      expect(signer.certificateChain).toHaveLength(1);
      expect(signer.certificateChain[0]).not.toEqual(signer.certificate);
    });
  });

  describe("errors", () => {
    it("rejects a certificate passed as the private key", async () => {
      const cert = await loadPem("ec-p256", "cert");

      await expect(PemSigner.create(cert, cert)).rejects.toThrow(
        /Expected a single PKCS#8 "PRIVATE KEY".*"CERTIFICATE"/,
      );
    });

    it("rejects a PKCS#1 RSA PRIVATE KEY label", async () => {
      const [key, cert] = await loadPair("rsa-2048");
      const pkcs1Label = key.replace(/PRIVATE KEY/g, "RSA PRIVATE KEY");

      await expect(PemSigner.create(pkcs1Label, cert)).rejects.toThrow(SignerError);
      await expect(PemSigner.create(pkcs1Label, cert)).rejects.toThrow(/RSA PRIVATE KEY/);
    });

    it("rejects a private key passed as the certificate", async () => {
      const key = await loadPem("ec-p256", "key");

      await expect(PemSigner.create(key, key)).rejects.toThrow(
        /Expected "CERTIFICATE" PEM blocks, got "PRIVATE KEY"/,
      );
    });

    it("rejects input with no PEM block", async () => {
      const cert = await loadPem("ec-p256", "cert");

      await expect(PemSigner.create("not a pem", cert)).rejects.toThrow(
        /Invalid private key PEM: no PEM block found/,
      );
      await expect(PemSigner.create("", cert)).rejects.toThrow(SignerError);
    });

    it("rejects a PEM block with invalid base64", async () => {
      const cert = await loadPem("ec-p256", "cert");
      const bad = "-----BEGIN PRIVATE KEY-----\n!!!notbase64!!!\n-----END PRIVATE KEY-----\n";

      await expect(PemSigner.create(bad, cert)).rejects.toThrow(/Invalid private key PEM/);
    });

    it("rejects a PEM block whose content is not DER", async () => {
      const key = await loadPem("ec-p256", "key");
      const garbage = derToPem(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), "CERTIFICATE");

      await expect(PemSigner.create(key, garbage)).rejects.toThrow(/Invalid certificate/);
    });

    it("rejects an EC key with an RSA certificate", async () => {
      const key = await loadPem("ec-p256", "key");
      const cert = await loadPem("rsa-2048", "cert");

      await expect(PemSigner.create(key, cert)).rejects.toThrow(
        /does not match certificate key algorithm/,
      );
    });

    it("rejects a P-256 key with a P-384 certificate", async () => {
      const key = await loadPem("ec-p256", "key");
      const cert = await loadPem("ec-p384", "cert");

      await expect(PemSigner.create(key, cert)).rejects.toThrow(
        /curve P-256 does not match certificate curve P-384/,
      );
    });

    it("rejects a key from a different key pair on the same curve", async () => {
      const [otherKey] = await generatePair("ec-p256");
      const cert = await loadPem("ec-p256", "cert");

      await expect(PemSigner.create(otherKey, cert)).rejects.toThrow(
        /Private key does not match the certificate's public key/,
      );
    });

    it("throws SignerError instances", async () => {
      const cert = await loadPem("ec-p256", "cert");

      await expect(PemSigner.create("garbage", cert)).rejects.toBeInstanceOf(SignerError);
    });
  });
});
