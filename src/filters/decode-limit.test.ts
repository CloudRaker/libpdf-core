import { PdfDict } from "#src/objects/pdf-dict";
import { PdfNumber } from "#src/objects/pdf-number";
import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { checkMaxDecodedBytes, DecodeLimitError } from "./decode-limit";
import type { FilterSpec } from "./filter";
import { FilterPipeline } from "./filter-pipeline";

const decode = (data: Uint8Array, spec: FilterSpec, maxOutput?: number) =>
  FilterPipeline.decode(data, spec, maxOutput);

/** LZW codes 65, 258, 259, ...: each code adds one byte to the last entry, so the output grows with the square of the input. */
function lzwBomb(codes: number): Uint8Array {
  const all = [65, ...Array.from({ length: codes }, (_, i) => 258 + i), 257];
  const out = new Uint8Array(Math.ceil((all.length * 9) / 8));
  let bit = 0;

  for (const code of all) {
    for (let b = 8; b >= 0; b--) {
      if ((code >> b) & 1) {
        out[bit >> 3] |= 0x80 >> (bit & 7);
      }

      bit++;
    }
  }

  return out;
}

describe("FilterPipeline.decode with maxOutput", () => {
  const zeros = new Uint8Array(4 * 1024 * 1024);
  const flate = zlibSync(zeros);

  it("stops FlateDecode at the limit", () => {
    expect(() => decode(flate, { name: "FlateDecode" }, 1024 * 1024)).toThrow(DecodeLimitError);
    expect(decode(flate, { name: "FlateDecode" }, zeros.length).length).toBe(zeros.length);
  });

  it("stops LZWDecode at the limit", () => {
    const bomb = lzwBomb(240);

    // 1 + 2 + ... + 241 bytes
    expect(decode(bomb, { name: "LZWDecode" }).length).toBe((241 * 242) / 2);
    expect(() => decode(bomb, { name: "LZWDecode" }, 10_000)).toThrow(DecodeLimitError);
  });

  it("stops RunLengthDecode at the limit", () => {
    // Each pair repeats one byte 128 times.
    const runs = new Uint8Array(2000).map((_, i) => (i % 2 === 0 ? 129 : 0x41));

    expect(() => decode(runs, { name: "RunLengthDecode" }, 64_000)).toThrow(DecodeLimitError);
  });

  it("stops ASCII85Decode at the limit", () => {
    const z = new TextEncoder().encode(`${"z".repeat(10_000)}~>`);

    expect(() => decode(z, { name: "ASCII85Decode" }, 1000)).toThrow(DecodeLimitError);
  });

  it("stops ASCIIHexDecode at the limit", () => {
    const hex = new TextEncoder().encode(`${"41".repeat(2000)}>`);

    expect(() => decode(hex, { name: "ASCIIHexDecode" }, 1000)).toThrow(DecodeLimitError);
  });

  it("stops CCITTFaxDecode before it allocates the rows of a large /Columns", () => {
    const params = PdfDict.of({ K: PdfNumber.of(-1), Columns: PdfNumber.of(1e9) });

    expect(() => decode(new Uint8Array(16), { name: "CCITTFaxDecode", params }, 1e6)).toThrow(
      DecodeLimitError,
    );
  });

  it("gives the same output under a limit that is not reached", () => {
    const text = new TextEncoder().encode("BT /F1 12 Tf (Hello) Tj ET ".repeat(5000));
    const valid = zlibSync(text);
    const cases = [
      valid,
      valid.subarray(0, valid.length - 40),
      // Sync-flush terminated, as PDFium writes it
      new Uint8Array([120, 156, 42, 228, 2, 0, 0, 0, 255, 255]),
      // A corrupt zlib header over valid deflate data
      new Uint8Array([0, 0, ...valid.subarray(2)]),
    ];

    for (const data of cases) {
      expect(decode(data, { name: "FlateDecode" }, 1e9)).toEqual(
        decode(data, { name: "FlateDecode" }),
      );
    }

    const lzw = lzwBomb(100);

    expect(decode(lzw, { name: "LZWDecode" }, 1e9)).toEqual(decode(lzw, { name: "LZWDecode" }));
  });

  it("refuses a limit that is not a number of bytes", () => {
    expect(() => checkMaxDecodedBytes(-1)).toThrow(RangeError);
    expect(() => checkMaxDecodedBytes(Number.NaN)).toThrow(RangeError);
  });
});
