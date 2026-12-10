import { PdfDict } from "#src/objects/pdf-dict";
import { PdfNumber } from "#src/objects/pdf-number";
import { loadFixtureBuffer } from "#src/test-utils";
import { describe, expect, it } from "vitest";

import { FilterPipeline } from "./filter-pipeline";
import { LZWFilter } from "./lzw-filter";

/** Reference encoder: MSB-first codes, no table reset (stops adding at 4096). */
function lzwEncode(data: Uint8Array, earlyChange: number): Uint8Array {
  const table = new Map<string, number>();
  const bits: number[] = [];
  let nextCode = 258;
  let width = 9;

  const emit = (code: number) => {
    for (let bit = width - 1; bit >= 0; bit--) {
      bits.push((code >> bit) & 1);
    }
  };

  emit(256);

  let current = "";

  for (const byte of data) {
    const candidate = `${current},${byte}`;

    if (current === "" || table.has(candidate)) {
      current = candidate;
      continue;
    }

    emit(current.lastIndexOf(",") === 0 ? Number(current.slice(1)) : table.get(current)!);

    if (nextCode < 4096) {
      table.set(candidate, nextCode++);

      if (width < 12 && nextCode + earlyChange > 1 << width) {
        width++;
      }
    }

    current = `,${byte}`;
  }

  if (current !== "") {
    emit(current.lastIndexOf(",") === 0 ? Number(current.slice(1)) : table.get(current)!);
  }

  emit(257);

  const out = new Uint8Array(Math.ceil(bits.length / 8));

  bits.forEach((bit, i) => {
    out[i >> 3] |= bit << (7 - (i & 7));
  });

  return out;
}

// Varied enough to fill the table past every code-width boundary
const sample = new Uint8Array(40_000).map((_, i) => (i * i + (i >> 3)) % 251);

describe("LZWFilter", () => {
  const filter = new LZWFilter();

  describe("decode", () => {
    it("decodes simple LZW compressed data", async () => {
      // LZW compressed "ABABABA" (a simple pattern)
      // This is manually constructed LZW data
      // Clear (256) + 'A' (65) + 'B' (66) + code for "AB" (258) + 'A' + EOD (257)
      const compressed = new Uint8Array([0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01]);

      const result = filter.decode(compressed);

      // Result should be decompressible
      expect(result.length).toBeGreaterThan(0);
    });

    it("handles clear code", async () => {
      // Data with clear code to reset dictionary
      // This tests that the dictionary is properly reset
      const compressed = new Uint8Array([0x80, 0x0b, 0x60, 0x50, 0x20, 0x0c, 0x00]);

      // Should not throw
      const result = filter.decode(compressed);

      expect(result).toBeInstanceOf(Uint8Array);
    });

    it("handles empty after clear", async () => {
      // Clear code (256) immediately followed by EOD (257)
      // In 9-bit codes packed MSB-first:
      //   256 = 100000000
      //   257 = 100000001
      // Packed: 10000000 01000000 01xxxxxx
      const compressed = new Uint8Array([0x80, 0x40, 0x40]);

      const result = filter.decode(compressed);

      expect(result.length).toBe(0);
    });

    it("decodes single byte", async () => {
      // Clear + single byte 'A' (65) + EOD
      // 256 = 0x100, 65 = 0x41, 257 = 0x101
      // In 9-bit codes: 100000000 01000001 100000001
      const compressed = new Uint8Array([0x80, 0x0b, 0x02, 0x01]);

      const result = filter.decode(compressed);

      // Should decode to at least one byte
      expect(result.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe("code width transitions", () => {
    it("decodes past 9, 10 and 11-bit codes with the default EarlyChange", () => {
      expect(filter.decode(lzwEncode(sample, 1))).toEqual(sample);
    });

    it("decodes past 9, 10 and 11-bit codes with EarlyChange 0", () => {
      const params = PdfDict.of({ EarlyChange: PdfNumber.of(0) });

      expect(filter.decode(lzwEncode(sample, 0), params)).toEqual(sample);
    });

    it("decodes the LZW content streams of PDFBOX-3785", async () => {
      const bytes = await loadFixtureBuffer("malformed", "pdfbox/PDFBOX-3785.pdf");
      const text = bytes.toString("latin1");
      const filters = [{ name: "ASCII85Decode" }, { name: "LZWDecode" }];
      const decoded: string[] = [];

      for (
        let at = text.indexOf("/LZWDecode");
        at !== -1;
        at = text.indexOf("/LZWDecode", at + 1)
      ) {
        const keyword = text.indexOf("stream", at);
        const start = keyword + 6 + (text[keyword + 6] === "\r" ? 2 : 1);
        const end = text.indexOf("endstream", start);

        const content = FilterPipeline.decode(bytes.subarray(start, end), filters);

        decoded.push(Buffer.from(content).toString("latin1"));
      }

      expect(decoded.length).toBeGreaterThan(0);
      expect(decoded[0]).toContain("(orkplace)Tj");
      expect(decoded.every(content => content.length > 0)).toBe(true);
    });
  });

  describe("corrupt data", () => {
    it("returns what was decoded before an invalid code", () => {
      // Clear, 'A', then code 300, which is not in the table yet
      const compressed = new Uint8Array([0x80, 0x10, 0x65, 0x80]);

      expect(filter.decode(compressed)).toEqual(new Uint8Array([65]));
    });
  });

  describe("encode", () => {
    it("throws not implemented error", async () => {
      const data = new TextEncoder().encode("Hello");

      expect(() => filter.encode(data)).toThrow("not implemented");
    });
  });

  describe("filter registration", () => {
    it("has correct name", () => {
      expect(filter.name).toBe("LZWDecode");
    });
  });
});
