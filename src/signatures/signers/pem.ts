/**
 * PEM signer.
 *
 * Signs using an unencrypted PKCS#8 private key and an X.509 certificate,
 * both in PEM form.
 */

import { toArrayBuffer } from "#src/helpers/buffer.ts";
import { type PemBlock, parsePem } from "#src/helpers/pem.ts";
import { ObjectIdentifier } from "asn1js";
import { Certificate, PrivateKeyInfo } from "pkijs";

import { getCrypto } from "../crypto";
import {
  OID_EC_PUBLIC_KEY,
  OID_RSA_ENCRYPTION,
  OID_SECP256R1,
  OID_SECP384R1,
  OID_SECP521R1,
} from "../oids";
import { SignerError } from "../types";
import type { DigestAlgorithm, KeyType, SignatureAlgorithm, Signer } from "../types";
import { CryptoKeySigner } from "./crypto-key";

const CURVES_BY_OID: Record<string, string> = {
  [OID_SECP256R1]: "P-256",
  [OID_SECP384R1]: "P-384",
  [OID_SECP521R1]: "P-521",
};

type ImportParams =
  | { name: "RSASSA-PKCS1-v1_5"; hash: "SHA-256" }
  | { name: "ECDSA"; namedCurve: string };

/**
 * Signer that uses a PEM private key and certificate.
 *
 * The algorithm comes from the certificate's public key:
 * - EC (P-256, P-384, P-521) signs with ECDSA
 * - RSA signs with RSASSA-PKCS1-v1_5 and SHA-256
 *
 * @example
 * ```typescript
 * const signer = await PemSigner.create(
 *   await readFile("key.pem", "utf8"),
 *   await readFile("cert.pem", "utf8"),
 * );
 * const { bytes } = await pdf.sign({ signer });
 * ```
 */
export class PemSigner implements Signer {
  readonly certificate: Uint8Array;
  readonly certificateChain: Uint8Array[];
  readonly keyType: KeyType;
  readonly signatureAlgorithm: SignatureAlgorithm;

  private readonly signer: CryptoKeySigner;

  private constructor(signer: CryptoKeySigner) {
    this.signer = signer;
    this.certificate = signer.certificate;
    this.certificateChain = signer.certificateChain;
    this.keyType = signer.keyType;
    this.signatureAlgorithm = signer.signatureAlgorithm;
  }

  /**
   * Create a PemSigner from a PEM private key and certificate.
   *
   * Extra certificates after the first in `certificatePem` become the
   * certificate chain, so a full-chain PEM bundle can be passed as is.
   *
   * @param privateKeyPem - Unencrypted PKCS#8 private key ("BEGIN PRIVATE KEY")
   * @param certificatePem - X.509 signing certificate, optionally followed by
   *   its chain [intermediate, ..., root]
   * @returns A new PemSigner instance
   * @throws {SignerError} if a PEM is malformed or has the wrong label, the key
   *   type is unsupported, or the key does not match the certificate
   */
  static async create(privateKeyPem: string, certificatePem: string): Promise<PemSigner> {
    const [keyBlock, ...extraKeyBlocks] = readPemBlocks(privateKeyPem, "private key");

    if (keyBlock.label !== "PRIVATE KEY" || extraKeyBlocks.length > 0) {
      throw new SignerError(
        `Expected a single PKCS#8 "PRIVATE KEY" PEM block, got "${keyBlock.label}"` +
          (extraKeyBlocks.length > 0 ? ` and ${extraKeyBlocks.length} more` : ""),
      );
    }

    const certBlocks = readPemBlocks(certificatePem, "certificate");
    const wrongCert = certBlocks.find(block => block.label !== "CERTIFICATE");

    if (wrongCert) {
      throw new SignerError(`Expected "CERTIFICATE" PEM blocks, got "${wrongCert.label}"`);
    }

    const [certificateDer, ...chainDer] = certBlocks.map(block => block.der);
    const certificate = parseDer(certificateDer, "certificate", der => Certificate.fromBER(der));
    const keyInfo = parseDer(keyBlock.der, "private key", der => PrivateKeyInfo.fromBER(der));

    const certAlgorithm = certificate.subjectPublicKeyInfo.algorithm;
    const keyAlgorithmOid = keyInfo.privateKeyAlgorithm.algorithmId;

    if (keyAlgorithmOid !== certAlgorithm.algorithmId) {
      throw new SignerError(
        `Private key algorithm ${keyAlgorithmOid} does not match certificate key algorithm ${certAlgorithm.algorithmId}`,
      );
    }

    let importParams: ImportParams;
    let keyType: KeyType;
    let signatureAlgorithm: SignatureAlgorithm;

    if (certAlgorithm.algorithmId === OID_EC_PUBLIC_KEY) {
      const curveOid = getCurveOid(certAlgorithm.algorithmParams);
      const namedCurve = curveOid ? CURVES_BY_OID[curveOid] : undefined;

      if (!namedCurve) {
        throw new SignerError(
          `Unsupported EC curve: ${curveOid ?? "missing or explicit parameters"}`,
        );
      }

      // PKCS#8 may omit the curve; when present it must agree with the certificate
      const keyCurveOid = getCurveOid(keyInfo.privateKeyAlgorithm.algorithmParams);

      if (keyCurveOid && keyCurveOid !== curveOid) {
        throw new SignerError(
          `Private key curve ${CURVES_BY_OID[keyCurveOid] ?? keyCurveOid} does not match certificate curve ${namedCurve}`,
        );
      }

      importParams = { name: "ECDSA", namedCurve };
      keyType = "EC";
      signatureAlgorithm = "ECDSA";
    } else if (certAlgorithm.algorithmId === OID_RSA_ENCRYPTION) {
      importParams = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
      keyType = "RSA";
      signatureAlgorithm = "RSASSA-PKCS1-v1_5";
    } else {
      throw new SignerError(`Unsupported certificate key algorithm: ${certAlgorithm.algorithmId}`);
    }

    const crypto = getCrypto();

    let privateKey: CryptoKey;
    let publicKey: CryptoKey;

    try {
      privateKey = await crypto.importKey(
        "pkcs8",
        toArrayBuffer(keyBlock.der),
        importParams,
        false,
        ["sign"],
      );
      publicKey = await crypto.importKey(
        "spki",
        certificate.subjectPublicKeyInfo.toSchema().toBER(false),
        importParams,
        false,
        ["verify"],
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      throw new SignerError(`Failed to import key: ${message}`);
    }

    const signer = new CryptoKeySigner(
      privateKey,
      certificateDer,
      keyType,
      signatureAlgorithm,
      chainDer,
    );

    // Same algorithm and curve can still be a different key pair; catch that now
    // rather than produce a signature that never verifies.
    const probe = new TextEncoder().encode("libpdf key check");
    const verifyParams =
      keyType === "EC" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
    const rawSignature = await crypto.sign(verifyParams, privateKey, probe);

    if (!(await crypto.verify(verifyParams, publicKey, rawSignature, probe))) {
      throw new SignerError("Private key does not match the certificate's public key");
    }

    return new PemSigner(signer);
  }

  sign(data: Uint8Array, algorithm: DigestAlgorithm): Promise<Uint8Array> {
    return this.signer.sign(data, algorithm);
  }
}

function readPemBlocks(pem: string, what: string): [PemBlock, ...PemBlock[]] {
  let blocks: PemBlock[];

  try {
    blocks = parsePem(pem);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    throw new SignerError(`Invalid ${what} PEM: ${message}`);
  }

  const [first, ...rest] = blocks;

  if (!first || first.der.length === 0) {
    throw new SignerError(`Invalid ${what} PEM: no PEM block found`);
  }

  return [first, ...rest];
}

function parseDer<T>(der: Uint8Array, what: string, parse: (der: ArrayBuffer) => T): T {
  try {
    return parse(toArrayBuffer(der));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    throw new SignerError(`Invalid ${what}: ${message}`);
  }
}

function getCurveOid(params: unknown): string | undefined {
  return params instanceof ObjectIdentifier ? params.valueBlock.toString() : undefined;
}
