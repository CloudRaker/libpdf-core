/**
 * Signature verification against pinned certificates.
 *
 * A signed field's `/ByteRange` is `[0 a b c]`: the file minus the `/Contents`
 * hex string, which sits in the gap `[a, b)`. `/Contents` is a DER CMS
 * `SignedData` with detached content (RFC 5652), the message being the two
 * spans.
 *
 * PDF Reference: Section 12.8 "Digital Signatures"
 */

import { PDF } from "#src/api/pdf";
import { bytesToHex, toArrayBuffer } from "#src/helpers/buffer";
import {
  CHAR_ANGLE_BRACKET_CLOSE,
  CHAR_ANGLE_BRACKET_OPEN,
  hexValue,
  isWhitespace,
} from "#src/helpers/chars";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfNumber } from "#src/objects/pdf-number";
import * as pkijs from "pkijs";

import { getCrypto } from "../crypto/crypto-engine";
import { parseCertificate } from "../formats/common";
import { isMlDsaSignedData, verifyMlDsaSignedData } from "../ml-dsa";
import { OID_SIGNED_DATA } from "../oids";
import { SignatureError, type VerifiedSignature } from "../types";

const SUPPORTED_SUB_FILTERS = new Set(["adbe.pkcs7.detached", "ETSI.CAdES.detached"]);

/**
 * Verifies signatures whose signer key is one of a fixed set of trusted keys.
 *
 * Checks each signature field with an `adbe.pkcs7.detached` or
 * `ETSI.CAdES.detached` signature and returns the first whose CMS signature
 * verifies over its `/ByteRange`. The signer certificate's SubjectPublicKeyInfo
 * must equal that of a trusted certificate. Trusted certificates may be
 * self-signed; their validity dates are not checked. No chain building,
 * revocation or timestamp checks. The ByteRange must start at byte 0 and end
 * inside the file. Malformed documents yield null, never an exception.
 *
 * Signature checks use the runtime's WebCrypto, so its limits apply: Cloudflare
 * Workers, for example, cannot import RSA keys whose public exponent is not 3
 * or 65537, and such signatures do not verify there.
 *
 * @example
 * ```typescript
 * const verified = await new PinnedKeyVerifier([certDer]).verify(bytes);
 *
 * if (verified) {
 *   // Read state from the signed revision: updates appended later are not in it.
 *   const signed = await PDF.load(verified.revision);
 * }
 * ```
 */
export class PinnedKeyVerifier {
  private readonly trusted: Set<string>;

  /**
   * @param trustedCertificates - DER-encoded X.509 certificates whose public keys are trusted
   * @throws {Error} If a certificate cannot be parsed
   */
  constructor(trustedCertificates: Uint8Array[]) {
    this.trusted = parseTrustedCertificates(trustedCertificates);
  }

  /**
   * @param bytes - The complete PDF file
   * @returns The first signature that verifies, or null when none does
   */
  async verify(bytes: Uint8Array): Promise<VerifiedSignature | null> {
    const byteRanges = await readByteRanges(bytes);
    const results = await Promise.all(
      byteRanges.map(byteRange => verifyByteRange(bytes, byteRange, this.trusted)),
    );

    return results.find(result => result !== null) ?? null;
  }
}

/**
 * The SubjectPublicKeyInfo of each certificate, as hex.
 *
 * @internal
 */
export function parseTrustedCertificates(certificates: Uint8Array[]): Set<string> {
  return new Set(
    certificates.map((der, index) => {
      try {
        return bytesToHex(spkiOf(parseCertificate(der)));
      } catch (error) {
        throw new Error(`Trusted certificate ${index} is not a DER-encoded X.509 certificate`, {
          cause: error,
        });
      }
    }),
  );
}

/**
 * Verify one ByteRange of `bytes`: the range must start at 0 and end inside
 * the file, and the gap must hold the `/Contents` hex string, whose CMS must
 * verify over the two spans under a trusted key.
 *
 * @internal
 */
export async function verifyByteRange(
  bytes: Uint8Array,
  byteRange: readonly number[],
  trusted: Set<string>,
): Promise<VerifiedSignature | null> {
  if (byteRange.length !== 4 || !byteRange.every(n => Number.isSafeInteger(n) && n >= 0)) {
    return null;
  }

  const [start, gapStart, gapEnd, tailLength] = byteRange;
  const end = gapEnd + tailLength;

  if (start !== 0 || gapStart >= gapEnd || end > bytes.length) {
    return null;
  }

  // Read /Contents from the gap itself: the parsed string may have gone through
  // decryption, while signature contents are never encrypted.
  const cms = decodeHexString(bytes.subarray(gapStart, gapEnd));

  if (!cms) {
    return null;
  }

  const signed = new Uint8Array(gapStart + tailLength);

  signed.set(bytes.subarray(0, gapStart));
  signed.set(bytes.subarray(gapEnd, end), gapStart);

  const signerSpki = await verifyDetachedCms(cms, signed, trusted);

  return signerSpki ? { signerSpki, revision: bytes.slice(0, end) } : null;
}

/**
 * Verify a detached CMS SignedData over `data`. Returns the SPKI of the signer
 * when it verifies under a trusted key, else null.
 *
 * @internal
 */
export async function verifyDetachedCms(
  cms: Uint8Array,
  data: Uint8Array,
  trusted: Set<string>,
): Promise<Uint8Array | null> {
  try {
    const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(cms));

    if (contentInfo.contentType !== OID_SIGNED_DATA) {
      return null;
    }

    const signedData = new pkijs.SignedData({ schema: contentInfo.content });

    // pkijs verifies embedded content instead of the data passed in, so an
    // attached signature would vouch for bytes other than the PDF's. A PDF
    // signature has exactly one signer (PDF Reference 12.8.3.3).
    if (signedData.encapContentInfo.eContent || signedData.signerInfos.length !== 1) {
      return null;
    }

    if (isMlDsaSignedData(signedData)) {
      const certificate = await verifyMlDsaSignedData(signedData, data);
      const spki = certificate && spkiOf(certificate);

      return spki && trusted.has(bytesToHex(spki)) ? spki : null;
    }

    const result = await signedData.verify(
      { signer: 0, data: toArrayBuffer(data), checkChain: false, extendedMode: true },
      getCrypto(),
    );

    if (!result.signatureVerified || !result.signerCertificate) {
      return null;
    }

    const signerSpki = spkiOf(result.signerCertificate);

    return trusted.has(bytesToHex(signerSpki)) ? signerSpki : null;
  } catch (error) {
    // A runtime that cannot verify ML-DSA is not a signature that does not verify
    if (error instanceof SignatureError) {
      throw error;
    }

    // pkijs throws on a digest or signature mismatch.
    return null;
  }
}

function spkiOf(certificate: pkijs.Certificate): Uint8Array {
  return new Uint8Array(certificate.subjectPublicKeyInfo.toSchema().toBER(false));
}

/** The /ByteRange of each signature field with a supported sub-filter. */
async function readByteRanges(bytes: Uint8Array): Promise<number[][]> {
  try {
    const pdf = await PDF.load(bytes);
    const byteRanges: number[][] = [];

    for (const field of pdf.getForm()?.getSignatureFields() ?? []) {
      const dict = field.getSignatureDict();
      const byteRange = dict?.get("ByteRange");

      if (
        SUPPORTED_SUB_FILTERS.has(dict?.getName("SubFilter")?.value ?? "") &&
        byteRange instanceof PdfArray
      ) {
        byteRanges.push(
          byteRange.toArray().map(n => (n instanceof PdfNumber ? n.value : Number.NaN)),
        );
      }
    }

    return byteRanges;
  } catch {
    return [];
  }
}

/**
 * Decode `<hex>` as written in a ByteRange gap. Whitespace is allowed between
 * digits; an odd final digit is padded with 0 (PDF Reference 7.3.4.3).
 */
function decodeHexString(raw: Uint8Array): Uint8Array | null {
  if (raw[0] !== CHAR_ANGLE_BRACKET_OPEN || raw.at(-1) !== CHAR_ANGLE_BRACKET_CLOSE) {
    return null;
  }

  const digits: number[] = [];

  for (const byte of raw.subarray(1, -1)) {
    if (isWhitespace(byte)) {
      continue;
    }

    const digit = hexValue(byte);

    if (digit < 0) {
      return null;
    }

    digits.push(digit);
  }

  const out = new Uint8Array((digits.length + 1) >> 1);

  for (let i = 0; i < out.length; i++) {
    out[i] = (digits[2 * i] << 4) | (digits[2 * i + 1] ?? 0);
  }

  return out;
}
