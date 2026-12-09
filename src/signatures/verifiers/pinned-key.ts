/**
 * Verification against pinned certificates.
 */

import type { VerifiedSignature, Verifier } from "../types";
import {
  parseTrustedCertificates,
  readSignedFields,
  sameRange,
  type TrustedKey,
  verifyByteRange,
} from "../verify";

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
 * const verifier = new PinnedKeyVerifier([certDer]);
 * const verified = await verifier.verify(bytes);
 *
 * if (verified) {
 *   // Read state from the signed revision: updates appended later are not in it.
 *   const signed = await PDF.load(verified.revision);
 * }
 * ```
 */
export class PinnedKeyVerifier implements Verifier {
  private readonly trusted: TrustedKey[];

  /**
   * @param trustedCertificates - DER-encoded X.509 certificates whose public keys are trusted
   * @throws {Error} If a certificate cannot be parsed
   */
  constructor(trustedCertificates: Uint8Array[]) {
    this.trusted = parseTrustedCertificates(trustedCertificates);
  }

  async verify(bytes: Uint8Array): Promise<VerifiedSignature | null> {
    if (this.trusted.length === 0) {
      return null;
    }

    for (const { byteRange } of await readSignedFields(bytes)) {
      // Sequential: stop at the first signature that verifies.
      // oxlint-disable-next-line no-await-in-loop
      const verified = await verifyByteRange(bytes, byteRange, this.trusted);

      if (!verified) {
        continue;
      }

      // The name comes from the signed revision so an appended update cannot rename it.
      // oxlint-disable-next-line no-await-in-loop
      const fieldName = (await readSignedFields(verified.revision)).find(field =>
        sameRange(field.byteRange, byteRange),
      )?.name;

      if (fieldName === undefined) {
        continue;
      }

      return { ...verified, fieldName };
    }

    return null;
  }
}
