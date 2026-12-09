/**
 * Signature verification against pinned certificates.
 *
 * A signed field's `/ByteRange` is `[0 a b c]`: the file minus the `/Contents`
 * hex string, which sits in the gap `[a, b)`. `/Contents` is a DER CMS
 * `SignedData` with detached content (RFC 5652), the message being the two
 * spans. Trust is a pinned key: the signer certificate's SubjectPublicKeyInfo
 * must equal that of a trusted certificate. No chain building, revocation or
 * timestamp checks.
 *
 * PDF Reference: Section 12.8 "Digital Signatures"
 */

import type { PDF } from "#src/api/pdf";
import { toArrayBuffer } from "#src/helpers/buffer";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfNumber } from "#src/objects/pdf-number";
import * as pkijs from "pkijs";

import { getCrypto } from "./crypto/crypto-engine";
import { OID_SIGNED_DATA } from "./oids";

/**
 * Options for {@link verifySignature}.
 */
export interface VerifySignatureOptions {
  /**
   * DER-encoded X.509 certificates whose public keys are trusted.
   *
   * A signature verifies when its signer certificate carries the same
   * SubjectPublicKeyInfo as one of these. The certificates may be self-signed;
   * their validity dates are not checked.
   */
  trustedCertificates: Uint8Array[];
}

/**
 * A signature that verified under a trusted certificate.
 */
export interface VerifiedSignature {
  /** DER SubjectPublicKeyInfo of the certificate that signed. */
  signerSpki: Uint8Array;

  /** Fully qualified name of the signature field, as of the signed revision. */
  fieldName: string;

  /**
   * The bytes the signature covers: the document as of the signed revision.
   *
   * Read the document state from these bytes, not from the full file:
   * incremental updates appended after signing are not part of them.
   */
  revision: Uint8Array;
}

const SUPPORTED_SUB_FILTERS = new Set(["adbe.pkcs7.detached", "ETSI.CAdES.detached"]);

const LESS_THAN = 0x3c;
const GREATER_THAN = 0x3e;

/**
 * Find the first signature that verifies under the trusted certificates.
 *
 * Never throws on malformed documents: anything that cannot be read or does
 * not verify is skipped.
 *
 * @param bytes - The complete PDF file
 * @param options - The trusted certificates
 * @param load - Loads a document from bytes (injected to avoid an import cycle with `PDF`)
 * @returns The first verified signature, or null when none verifies
 * @throws {Error} If a trusted certificate cannot be parsed
 */
export async function verifySignature(
  bytes: Uint8Array,
  options: VerifySignatureOptions,
  load: (bytes: Uint8Array) => Promise<PDF>,
): Promise<VerifiedSignature | null> {
  const trusted = parseTrustedCertificates(options.trustedCertificates);

  if (trusted.length === 0) {
    return null;
  }

  for (const { byteRange } of await readSignedFields(bytes, load)) {
    // Sequential: stop at the first signature that verifies.
    // oxlint-disable-next-line no-await-in-loop
    const verified = await verifyByteRange(bytes, byteRange, trusted);

    if (!verified) {
      continue;
    }

    // The name comes from the signed revision so an appended update cannot rename it.
    // oxlint-disable-next-line no-await-in-loop
    const fieldName = (await readSignedFields(verified.revision, load)).find(field =>
      sameRange(field.byteRange, byteRange),
    )?.name;

    if (fieldName === undefined) {
      continue;
    }

    return { ...verified, fieldName };
  }

  return null;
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
  trusted: TrustedKey[],
): Promise<{ signerSpki: Uint8Array; revision: Uint8Array } | null> {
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

  if (!signerSpki) {
    return null;
  }

  return { signerSpki, revision: bytes.slice(0, end) };
}

/**
 * Verify a detached CMS SignedData over `data`. Returns the SPKI of the signer
 * when one signer verifies under a trusted key, else null.
 *
 * @internal
 */
export async function verifyDetachedCms(
  cms: Uint8Array,
  data: Uint8Array,
  trusted: TrustedKey[],
): Promise<Uint8Array | null> {
  try {
    const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(cms));

    if (contentInfo.contentType !== OID_SIGNED_DATA) {
      return null;
    }

    const signedData = new pkijs.SignedData({ schema: contentInfo.content });

    // pkijs verifies embedded content instead of the data passed in, so an
    // attached signature would vouch for bytes other than the PDF's.
    if (signedData.encapContentInfo.eContent) {
      return null;
    }

    // Trusted certificates go after the embedded ones so a signer that does not
    // embed its certificate can still be found by its signer identifier.
    signedData.certificates = [
      ...(signedData.certificates ?? []),
      ...trusted.map(key => key.certificate),
    ];

    for (let signer = 0; signer < signedData.signerInfos.length; signer++) {
      // oxlint-disable-next-line no-await-in-loop
      const signerSpki = await verifySigner(signedData, signer, data, trusted);

      if (signerSpki) {
        return signerSpki;
      }
    }

    return null;
  } catch {
    return null;
  }
}

async function verifySigner(
  signedData: pkijs.SignedData,
  signer: number,
  data: Uint8Array,
  trusted: TrustedKey[],
): Promise<Uint8Array | null> {
  try {
    const result = await signedData.verify(
      { signer, data: toArrayBuffer(data), checkChain: false, extendedMode: true },
      getCrypto(),
    );

    if (!result.signatureVerified || !result.signerCertificate) {
      return null;
    }

    const signerSpki = spkiOf(result.signerCertificate);

    return trusted.some(key => equalBytes(key.spki, signerSpki)) ? signerSpki : null;
  } catch {
    // pkijs throws on a digest or signature mismatch.
    return null;
  }
}

/** @internal */
export interface TrustedKey {
  certificate: pkijs.Certificate;
  spki: Uint8Array;
}

/** @internal */
export function parseTrustedCertificates(certificates: Uint8Array[]): TrustedKey[] {
  return certificates.map((der, index) => {
    let certificate: pkijs.Certificate;

    try {
      certificate = pkijs.Certificate.fromBER(toArrayBuffer(der));
    } catch (error) {
      throw new Error(`Trusted certificate ${index} is not a DER-encoded X.509 certificate`, {
        cause: error,
      });
    }

    return { certificate, spki: spkiOf(certificate) };
  });
}

function spkiOf(certificate: pkijs.Certificate): Uint8Array {
  return new Uint8Array(certificate.subjectPublicKeyInfo.toSchema().toBER(false));
}

interface SignedField {
  name: string;
  byteRange: number[];
}

async function readSignedFields(
  bytes: Uint8Array,
  load: (bytes: Uint8Array) => Promise<PDF>,
): Promise<SignedField[]> {
  try {
    const pdf = await load(bytes);
    const fields: SignedField[] = [];

    for (const field of pdf.getForm()?.getSignatureFields() ?? []) {
      const dict = field.getSignatureDict();
      const subFilter = dict?.getName("SubFilter")?.value;
      const byteRange = dict?.get("ByteRange");

      if (!subFilter || !SUPPORTED_SUB_FILTERS.has(subFilter) || !(byteRange instanceof PdfArray)) {
        continue;
      }

      fields.push({
        name: field.name,
        byteRange: byteRange.toArray().map(n => (n instanceof PdfNumber ? n.value : Number.NaN)),
      });
    }

    return fields;
  } catch {
    return [];
  }
}

/**
 * Decode `<hex>` as written in a ByteRange gap. Whitespace is allowed between
 * digits; an odd final digit is padded with 0 (PDF Reference 7.3.4.3).
 */
function decodeHexString(raw: Uint8Array): Uint8Array | null {
  if (raw.length < 2 || raw[0] !== LESS_THAN || raw[raw.length - 1] !== GREATER_THAN) {
    return null;
  }

  const out = new Uint8Array((raw.length - 2 + 1) >> 1);
  let length = 0;
  let high = -1;

  for (let i = 1; i < raw.length - 1; i++) {
    const c = raw[i];

    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00) {
      continue;
    }

    const digit = hexDigit(c);

    if (digit < 0) {
      return null;
    }

    if (high < 0) {
      high = digit;
      continue;
    }

    out[length++] = (high << 4) | digit;
    high = -1;
  }

  if (high >= 0) {
    out[length++] = high << 4;
  }

  return out.subarray(0, length);
}

function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) {
    return c - 0x30;
  }

  if (c >= 0x41 && c <= 0x46) {
    return c - 0x37;
  }

  if (c >= 0x61 && c <= 0x66) {
    return c - 0x57;
  }

  return -1;
}

function sameRange(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
