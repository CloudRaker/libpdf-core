/**
 * ML-DSA (FIPS 204) in CMS (RFC 9882), which pkijs cannot verify.
 */

import { bytesToHex } from "#src/helpers/buffer.ts";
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
import type { DigestAlgorithm, MlDsaAlgorithm } from "./types";
import { hashData } from "./utils";

export const ML_DSA_OIDS: Record<MlDsaAlgorithm, string> = {
  "ML-DSA-44": OID_ML_DSA_44,
  "ML-DSA-65": OID_ML_DSA_65,
  "ML-DSA-87": OID_ML_DSA_87,
};

const PARAMETER_SETS: Record<string, "ml_dsa44" | "ml_dsa65" | "ml_dsa87" | undefined> = {
  [OID_ML_DSA_44]: "ml_dsa44",
  [OID_ML_DSA_65]: "ml_dsa65",
  [OID_ML_DSA_87]: "ml_dsa87",
};

const DIGEST_ALGORITHMS: Record<string, DigestAlgorithm | undefined> = {
  [OID_SHA256]: "SHA-256",
  [OID_SHA384]: "SHA-384",
  [OID_SHA512]: "SHA-512",
};

/** True when the first SignerInfo of `signedData` is an ML-DSA signature. */
export function isMlDsaSignedData(signedData: pkijs.SignedData): boolean {
  return signedData.signerInfos[0]?.signatureAlgorithm.algorithmId in PARAMETER_SETS;
}

/**
 * Verify the first SignerInfo of `signedData`, an ML-DSA signature with signed
 * attributes, over `content`. Returns the signing certificate, which must be in
 * the SignedData, or null when the signature does not verify.
 *
 * The noble implementation is loaded only when such a signature shows up.
 *
 * @throws {Error} if the SignerInfo cannot be checked at all
 */
export async function verifyMlDsaSignedData(
  signedData: pkijs.SignedData,
  content: Uint8Array,
): Promise<pkijs.Certificate | null> {
  const signerInfo = signedData.signerInfos[0];
  const { sid, signedAttrs } = signerInfo;
  const parameterSet = PARAMETER_SETS[signerInfo.signatureAlgorithm.algorithmId];
  const certificate = signedData.certificates?.find(
    (c): c is pkijs.Certificate =>
      c instanceof pkijs.Certificate &&
      sid instanceof pkijs.IssuerAndSerialNumber &&
      c.issuer.isEqual(sid.issuer) &&
      c.serialNumber.isEqual(sid.serialNumber),
  );

  if (!parameterSet) {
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

  // The signature covers the signed attributes as a DER SET, not with their [0] IMPLICIT tag.
  const toBeSigned = new Uint8Array(signedAttrs.encodedValue).slice();

  toBeSigned[0] = 0x31;

  const mlDsa = (await import("@noble/post-quantum/ml-dsa.js"))[parameterSet];
  const verified = mlDsa.verify(
    signerInfo.signature.valueBlock.valueHexView,
    toBeSigned,
    spki.subjectPublicKey.valueBlock.valueHexView,
  );

  return verified ? certificate : null;
}
