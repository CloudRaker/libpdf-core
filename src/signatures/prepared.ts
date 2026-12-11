/**
 * Deferred ("external") signing: a PDF with a reserved /Contents, ready for a CMS
 * that the caller builds outside the library.
 */

import {
  type ByteRangeValues,
  extractSignedBytes,
  findPlaceholders,
  type PlaceholderInfo,
  patchContents,
} from "./placeholder";
import type { SignWarning } from "./types";

/** The result of `pdf.prepareSignature()`. */
export class PreparedSignature {
  /** The PDF with /ByteRange set and /Contents still zero. Do not edit it. */
  readonly bytes: Uint8Array;

  /** The /ByteRange as `[0, length1, offset2, length2]`. */
  readonly byteRange: readonly [number, number, number, number];

  /** Size in bytes that /Contents can hold. */
  readonly contentsSize: number;

  readonly warnings: SignWarning[];

  private readonly placeholders: PlaceholderInfo;

  constructor(
    bytes: Uint8Array,
    placeholders: PlaceholderInfo,
    byteRange: ByteRangeValues,
    warnings: SignWarning[],
  ) {
    this.bytes = bytes;
    this.placeholders = placeholders;
    this.byteRange = [0, byteRange.length1, byteRange.offset2, byteRange.length2];
    this.contentsSize = placeholders.contentsLength / 2;
    this.warnings = warnings;
  }

  /** The bytes that the signature covers: all of `bytes` except /Contents. Each call copies. */
  signedBytes(): Uint8Array {
    const [offset1, length1, offset2, length2] = this.byteRange;

    return extractSignedBytes(this.bytes, { offset1, length1, offset2, length2 });
  }

  /**
   * Write a DER CMS into /Contents and return the signed PDF. `bytes` stays
   * unchanged, so one preparation can serve a retry.
   *
   * @throws {PlaceholderError} if the CMS is larger than `contentsSize`
   */
  embed(cms: Uint8Array): Uint8Array {
    const out = this.bytes.slice();

    patchContents(out, this.placeholders, cms);

    return out;
  }
}

/**
 * Embed a CMS into prepared bytes when the `PreparedSignature` object is gone,
 * for example after the bytes went through storage. It fills the last
 * signature placeholder in `bytes`.
 *
 * @throws {PlaceholderError} if the CMS is larger than the reserved space
 */
export function embedSignature(bytes: Uint8Array, cms: Uint8Array): Uint8Array {
  const out = bytes.slice();

  patchContents(out, findPlaceholders(out), cms);

  return out;
}
