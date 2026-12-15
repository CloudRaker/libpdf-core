/**
 * ML-DSA (FIPS 204) in CMS (RFC 9882), which pkijs cannot verify.
 */

import { bytesToHex, toArrayBuffer } from "#src/helpers/buffer.ts";
import { OctetString } from "asn1js";
import * as pkijs from "pkijs";

import {
  OID_MESSAGE_DIGEST,
  OID_ML_DSA_44,
  OID_ML_DSA_65,
  OID_ML_DSA_87,
  OID_SHA256,
  OID_SHA384,
  OID_SHA512,
} from "./oids";
import {
  type DigestAlgorithm,
  type MlDsaAlgorithm,
  type SignatureAlgorithm,
  SignatureError,
} from "./types";
import { hashData, signedAttributesToBeSigned } from "./utils";

export const ML_DSA_OIDS: Record<MlDsaAlgorithm, string> = {
  "ML-DSA-44": OID_ML_DSA_44,
  "ML-DSA-65": OID_ML_DSA_65,
  "ML-DSA-87": OID_ML_DSA_87,
};

/**
 * The digests strong enough for each parameter set (RFC 9882, table 1), of
 * those that the library has. SHA-512 suits all three.
 */
export const ML_DSA_DIGESTS = {
  "ML-DSA-44": ["SHA-256", "SHA-384", "SHA-512"],
  "ML-DSA-65": ["SHA-384", "SHA-512"],
  "ML-DSA-87": ["SHA-512"],
} as const satisfies Record<MlDsaAlgorithm, readonly DigestAlgorithm[]>;

export function isMlDsaAlgorithm(algorithm: SignatureAlgorithm): algorithm is MlDsaAlgorithm {
  return algorithm in ML_DSA_DIGESTS;
}

const ALGORITHMS: Record<string, MlDsaAlgorithm | undefined> = {
  [OID_ML_DSA_44]: "ML-DSA-44",
  [OID_ML_DSA_65]: "ML-DSA-65",
  [OID_ML_DSA_87]: "ML-DSA-87",
};

const NOBLE_PARAMETER_SETS = {
  "ML-DSA-44": "ml_dsa44",
  "ML-DSA-65": "ml_dsa65",
  "ML-DSA-87": "ml_dsa87",
} as const;

/** False once the runtime has refused ML-DSA in WebCrypto: it is not asked again. */
let webCryptoHasMlDsa = true;

/** The optional package that verifies ML-DSA where WebCrypto cannot */
async function loadNoble(): Promise<typeof import("@noble/post-quantum/ml-dsa.js")> {
  try {
    return await import("@noble/post-quantum/ml-dsa.js");
  } catch (error) {
    throw new SignatureError(
      "ML_DSA_UNSUPPORTED",
      "This runtime has no ML-DSA in WebCrypto. Install @noble/post-quantum to verify " +
        `ML-DSA signatures: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Verify a pure ML-DSA signature (empty context) with the key of `spki`.
 *
 * WebCrypto does it where the runtime has ML-DSA (Node.js 24, Bun, and Workers
 * with the flag webcrypto_modern_algorithms). Other runtimes need the optional
 * package @noble/post-quantum.
 */
async function verifyMlDsa(
  algorithm: MlDsaAlgorithm,
  spki: pkijs.PublicKeyInfo,
  signature: Uint8Array,
  message: Uint8Array,
): Promise<boolean> {
  if (webCryptoHasMlDsa) {
    try {
      const key = await crypto.subtle.importKey(
        "spki",
        spki.toSchema().toBER(false),
        { name: algorithm },
        false,
        ["verify"],
      );

      return await crypto.subtle.verify(
        { name: algorithm },
        key,
        toArrayBuffer(signature),
        toArrayBuffer(message),
      );
    } catch (error) {
      // WebCrypto has ML-DSA: a key or signature that it refuses does not verify.
      // Only an unknown algorithm goes to the fallback, so that a bad file cannot
      // select the backend.
      if (!(error instanceof Error && error.name === "NotSupportedError")) {
        return false;
      }

      webCryptoHasMlDsa = false;
    }
  }

  const noble = await loadNoble();

  return noble[NOBLE_PARAMETER_SETS[algorithm]].verify(
    signature,
    message,
    spki.subjectPublicKey.valueBlock.valueHexView,
  );
}

const DIGEST_ALGORITHMS: Record<string, DigestAlgorithm | undefined> = {
  [OID_SHA256]: "SHA-256",
  [OID_SHA384]: "SHA-384",
  [OID_SHA512]: "SHA-512",
};

/** True when the first SignerInfo of `signedData` is an ML-DSA signature. */
export function isMlDsaSignedData(signedData: pkijs.SignedData): boolean {
  return signedData.signerInfos[0]?.signatureAlgorithm.algorithmId in ALGORITHMS;
}

/**
 * Verify the first SignerInfo of `signedData`, an ML-DSA signature with signed
 * attributes, over `content`. Returns the signing certificate, which must be in
 * the SignedData, or null when the signature does not verify.
 *
 * @throws {SignatureError} with the code ML_DSA_UNSUPPORTED if the runtime cannot verify ML-DSA
 * @throws {Error} if the SignerInfo cannot be checked at all
 */
export async function verifyMlDsaSignedData(
  signedData: pkijs.SignedData,
  content: Uint8Array,
): Promise<pkijs.Certificate | null> {
  const signerInfo = signedData.signerInfos[0];
  const { sid, signedAttrs } = signerInfo;
  const algorithm = ALGORITHMS[signerInfo.signatureAlgorithm.algorithmId];
  const certificate = signedData.certificates?.find(
    (c): c is pkijs.Certificate =>
      c instanceof pkijs.Certificate &&
      sid instanceof pkijs.IssuerAndSerialNumber &&
      c.issuer.isEqual(sid.issuer) &&
      c.serialNumber.isEqual(sid.serialNumber),
  );

  if (!algorithm) {
    throw new Error("not an ML-DSA signature");
  }

  if (!certificate) {
    throw new Error("its signing certificate is not in the token");
  }

  const digestAlgorithm = DIGEST_ALGORITHMS[signerInfo.digestAlgorithm.algorithmId];

  if (!signedAttrs || !digestAlgorithm) {
    throw new Error("no signed attributes with a supported digest");
  }

  const spki = certificate.subjectPublicKeyInfo;
  const messageDigest = signedAttrs.attributes.find(a => a.type === OID_MESSAGE_DIGEST)?.values[0];

  if (
    spki.algorithm.algorithmId !== signerInfo.signatureAlgorithm.algorithmId ||
    !(messageDigest instanceof OctetString) ||
    bytesToHex(messageDigest.valueBlock.valueHexView) !==
      bytesToHex(await hashData(content, digestAlgorithm))
  ) {
    return null;
  }

  const verified = await verifyMlDsa(
    algorithm,
    spki,
    signerInfo.signature.valueBlock.valueHexView,
    signedAttributesToBeSigned(signedAttrs.encodedValue),
  );

  return verified ? certificate : null;
}
