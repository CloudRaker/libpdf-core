/**
 * Shared utilities for signature operations.
 */

import { fromBER } from "asn1js";
import * as pkijs from "pkijs";

import { toArrayBuffer } from "../helpers/buffer";
import { OID_SIGNED_DATA, OID_TIMESTAMP_TOKEN } from "./oids";
import type { DigestAlgorithm } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Hashing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Hash data using the specified algorithm.
 *
 * Uses the Web Crypto API for native-speed hashing, which is significantly
 * faster than pure-JS implementations for large inputs (e.g. hashing an
 * entire PDF during signing).
 *
 * @param data - Data to hash
 * @param algorithm - Digest algorithm
 * @returns Hash bytes
 */
/** DER tag of a SET OF */
export const DER_TAG_SET = 0x31;

/**
 * The signed attributes as a signature covers them. In a SignerInfo they have
 * the tag [0] IMPLICIT; the signature is over the same bytes with the tag of a
 * SET OF (RFC 5652, section 5.4).
 */
export function signedAttributesToBeSigned(encoded: ArrayBuffer | Uint8Array): Uint8Array {
  const toBeSigned = new Uint8Array(encoded).slice();

  toBeSigned[0] = DER_TAG_SET;

  return toBeSigned;
}

export async function hashData(data: Uint8Array, algorithm: DigestAlgorithm): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>);

  return new Uint8Array(digest);
}

// ─────────────────────────────────────────────────────────────────────────────
// DER Utilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Strip zero-padding from DER bytes.
 *
 * PDF signature /Contents values are padded with zeros to the placeholder size.
 * Instead of blindly removing trailing zeros (which could be valid DER data),
 * this reads the DER length prefix to find the actual content length.
 *
 * @param bytes - DER bytes, possibly followed by zero padding
 * @returns The DER element without padding, or the input when the length cannot be read
 */
export function stripDerPadding(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 2) {
    return bytes;
  }

  const lengthByte = bytes[1];

  if (lengthByte < 128) {
    const totalLength = 2 + lengthByte;

    return bytes.subarray(0, Math.min(totalLength, bytes.length));
  }

  // Long form: low 7 bits tell how many bytes follow for the length
  const numLengthBytes = lengthByte & 0x7f;

  if (numLengthBytes === 0 || numLengthBytes > 4 || 2 + numLengthBytes > bytes.length) {
    // Invalid or indefinite length - return as-is
    return bytes;
  }

  let contentLength = 0;

  for (let i = 0; i < numLengthBytes; i++) {
    contentLength = contentLength * 256 + bytes[2 + i];
  }

  const totalLength = 2 + numLengthBytes + contentLength;

  return bytes.subarray(0, Math.min(totalLength, bytes.length));
}

// ─────────────────────────────────────────────────────────────────────────────
// Timestamp Token Utilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract certificates from a timestamp token.
 *
 * A timestamp token is a CMS ContentInfo containing SignedData.
 * The SignedData structure includes the TSA's certificates.
 *
 * @param timestampToken - DER-encoded timestamp token
 * @returns Array of DER-encoded certificates from the timestamp
 */
export function extractTimestampCertificates(timestampToken: Uint8Array): Uint8Array[] {
  const asn1 = fromBER(toArrayBuffer(timestampToken));

  if (asn1.offset === -1) {
    throw new Error("Failed to parse timestamp token");
  }

  // Parse as ContentInfo
  const contentInfo = new pkijs.ContentInfo({ schema: asn1.result });

  // The content should be SignedData
  if (contentInfo.contentType !== OID_SIGNED_DATA) {
    throw new Error("Timestamp token is not SignedData");
  }

  // Parse the SignedData
  const signedData = new pkijs.SignedData({ schema: contentInfo.content });

  // Extract certificates
  const certificates: Uint8Array[] = [];

  if (signedData.certificates) {
    for (const cert of signedData.certificates) {
      if (cert instanceof pkijs.Certificate) {
        const certDer = cert.toSchema().toBER(false);

        certificates.push(new Uint8Array(certDer));
      }
    }
  }

  return certificates;
}

/**
 * Extract certificates from a CMS signature (SignedData).
 *
 * This extracts the signer's certificate and any chain certificates
 * embedded in the CMS SignedData structure.
 *
 * @param cmsSignature - DER-encoded CMS SignedData (as used in PDF /Contents)
 * @returns Array of DER-encoded certificates
 */
export function extractCmsCertificates(cmsSignature: Uint8Array): Uint8Array[] {
  const asn1 = fromBER(toArrayBuffer(cmsSignature));

  if (asn1.offset === -1) {
    throw new Error("Failed to parse CMS signature");
  }

  // Parse as ContentInfo
  const contentInfo = new pkijs.ContentInfo({ schema: asn1.result });

  // The content should be SignedData
  if (contentInfo.contentType !== OID_SIGNED_DATA) {
    throw new Error("CMS signature is not SignedData");
  }

  // Parse the SignedData
  const signedData = new pkijs.SignedData({ schema: contentInfo.content });

  // Extract certificates
  const certificates: Uint8Array[] = [];

  if (signedData.certificates) {
    for (const cert of signedData.certificates) {
      if (cert instanceof pkijs.Certificate) {
        const certDer = cert.toSchema().toBER(false);
        certificates.push(new Uint8Array(certDer));
      }
    }
  }

  return certificates;
}

/**
 * Extract the timestamp token from a CMS signature's unsigned attributes.
 *
 * Looks for the id-aa-signatureTimeStampToken attribute (OID 1.2.840.113549.1.9.16.2.14)
 * in the SignerInfo's unsigned attributes.
 *
 * @param cmsSignature - DER-encoded CMS SignedData
 * @returns DER-encoded timestamp token, or null if not present
 */
export function extractTimestampFromCms(cmsSignature: Uint8Array): Uint8Array | null {
  const asn1 = fromBER(toArrayBuffer(cmsSignature));

  if (asn1.offset === -1) {
    return null;
  }

  try {
    const contentInfo = new pkijs.ContentInfo({ schema: asn1.result });

    if (contentInfo.contentType !== OID_SIGNED_DATA) {
      return null;
    }

    const signedData = new pkijs.SignedData({ schema: contentInfo.content });

    // Check first signer's unsigned attributes
    if (signedData.signerInfos.length > 0) {
      const signerInfo = signedData.signerInfos[0];

      if (signerInfo.unsignedAttrs) {
        for (const attr of signerInfo.unsignedAttrs.attributes) {
          if (attr.type === OID_TIMESTAMP_TOKEN && attr.values.length > 0) {
            // The value is the timestamp token (ContentInfo)
            const tokenDer = attr.values[0].toBER(false);

            return new Uint8Array(tokenDer);
          }
        }
      }
    }
  } catch (error) {
    console.warn(`Could not extract timestamp from CMS signature`);
    console.warn(error);

    // Parse error, no timestamp
  }

  return null;
}
