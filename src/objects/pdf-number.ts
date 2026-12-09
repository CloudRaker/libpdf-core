import { formatPdfNumber } from "#src/helpers/format";
import type { ByteWriter } from "#src/io/byte-writer";

import type { PdfPrimitive } from "./pdf-primitive";

/**
 * PDF numeric object (integer or real).
 *
 * In PDF: `42`, `-3.14`, `0.5`
 */
export class PdfNumber implements PdfPrimitive {
  get type(): "number" {
    return "number";
  }

  /**
   * @param value The value of the number.
   * @param raw The characters of the number in a parsed file. When given,
   *   the number is written with these characters, so an object that is
   *   written again keeps the numbers that did not change (`612.0` stays
   *   `612.0`).
   */
  constructor(
    readonly value: number,
    private readonly raw?: string,
  ) {}

  /**
   * Returns true if this number is an integer (no fractional part).
   */
  isInteger(): boolean {
    return Number.isInteger(this.value);
  }

  static of(value: number): PdfNumber {
    return new PdfNumber(value);
  }

  toBytes(writer: ByteWriter): void {
    writer.writeAscii(this.raw ?? formatPdfNumber(this.value));
  }
}
