import { unzlibSync, zlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { FlateFilter } from "./flate-filter";

describe("FlateFilter", () => {
  const filter = new FlateFilter();

  describe("decode", () => {
    it("decodes simple compressed data", async () => {
      const original = new TextEncoder().encode("Hello, World!");
      const compressed = zlibSync(original);

      const result = filter.decode(compressed);

      expect(new TextDecoder().decode(result)).toBe("Hello, World!");
    });

    it("decodes repeated data (high compression)", async () => {
      const original = new TextEncoder().encode("AAAA".repeat(1000));
      const compressed = zlibSync(original);

      const result = filter.decode(compressed);

      expect(result).toEqual(original);
      expect(compressed.length).toBeLessThan(original.length / 10);
    });

    it("decodes binary data", async () => {
      const original = new Uint8Array([0, 1, 127, 128, 254, 255]);
      const compressed = zlibSync(original);

      const result = filter.decode(compressed);

      expect(result).toEqual(original);
    });

    it("decodes empty stream", async () => {
      const original = new Uint8Array(0);
      const compressed = zlibSync(original);

      const result = filter.decode(compressed);

      expect(result.length).toBe(0);
    });

    it("decodes large data", async () => {
      // Use moderately sized data to avoid timeout
      const original = new Uint8Array(10000);
      for (let i = 0; i < original.length; i++) {
        original[i] = i % 256;
      }
      const compressed = zlibSync(original);

      const result = filter.decode(compressed);

      expect(result).toEqual(original);
    }, 30000); // 30 second timeout for large data
  });

  describe("encode", () => {
    it("encodes simple data", async () => {
      const original = new TextEncoder().encode("Hello, World!");

      const encoded = filter.encode(original);

      // Verify it's valid zlib by decoding
      const decoded = unzlibSync(encoded);
      expect(new TextDecoder().decode(decoded)).toBe("Hello, World!");
    });

    it("achieves compression on repeated data", async () => {
      const original = new TextEncoder().encode("AAAA".repeat(1000));

      const encoded = filter.encode(original);

      expect(encoded.length).toBeLessThan(original.length);
    });
  });

  describe("round-trip", () => {
    it("preserves text data", async () => {
      const original = new TextEncoder().encode("Hello, World! This is a test.");

      const encoded = filter.encode(original);
      const decoded = filter.decode(encoded);

      expect(decoded).toEqual(original);
    });

    it("preserves binary data", async () => {
      const original = new Uint8Array(256);
      for (let i = 0; i < 256; i++) {
        original[i] = i;
      }

      const encoded = filter.encode(original);
      const decoded = filter.decode(encoded);

      expect(decoded).toEqual(original);
    });

    it("preserves large data", async () => {
      const original = new Uint8Array(50000);
      for (let i = 0; i < original.length; i++) {
        original[i] = Math.floor(Math.random() * 256);
      }

      const encoded = filter.encode(original);
      const decoded = filter.decode(encoded);

      expect(decoded).toEqual(original);
    });
  });

  describe("sync-flush streams", () => {
    // Some PDF generators (notably PDFium) produce zlib streams terminated
    // with a sync-flush marker (00 00 FF FF) instead of a proper final
    // block and Adler-32 checksum. These are the actual byte sequences
    // from the PDF reported in issue #16.

    it("decodes a small sync-flush stream", () => {
      // Decompresses to "q\n" — a PDF content stream save-state operator
      const syncFlush = new Uint8Array([120, 156, 42, 228, 2, 0, 0, 0, 255, 255]);

      const result = filter.decode(syncFlush);

      expect(new TextDecoder().decode(result)).toBe("q\n");
    });

    it("decodes a larger sync-flush stream with PDF content", () => {
      // Decompresses to "/ADBE_FillSign BMC \nq \n/Fm0 Do \nQ \nEMC"
      const syncFlush = new Uint8Array([
        120, 156, 210, 119, 116, 113, 114, 141, 119, 203, 204, 201, 9, 206, 76, 207, 83, 112, 242,
        117, 86, 224, 42, 84, 224, 210, 119, 203, 53, 80, 112, 201, 87, 224, 10, 84, 224, 114, 245,
        117, 6, 0, 0, 0, 255, 255,
      ]);

      const result = filter.decode(syncFlush);

      expect(new TextDecoder().decode(result)).toBe("/ADBE_FillSign BMC \nq \n/Fm0 Do \nQ \nEMC");
    });

    it("decodes another small sync-flush stream", () => {
      // Decompresses to "\nQ\n" — a PDF content stream restore-state operator
      const syncFlush = new Uint8Array([120, 156, 226, 10, 228, 2, 0, 0, 0, 255, 255]);

      const result = filter.decode(syncFlush);

      expect(new TextDecoder().decode(result)).toBe("\nQ\n");
    });

    it("still handles well-formed streams normally", () => {
      const original = new TextEncoder().encode("Hello, World!");
      const compressed = zlibSync(original);

      const result = filter.decode(compressed);

      expect(new TextDecoder().decode(result)).toBe("Hello, World!");
    });

    const large = new Uint8Array(300_000).map((_, i) => (i * 31 + (i >> 8)) & 0xff);

    // Non-final stored blocks: zlib header, then LEN/NLEN and raw bytes each
    const storedBlocks = (data: Uint8Array): number[] => {
      const bytes = [0x78, 0x01];

      for (let offset = 0; offset < data.length; offset += 0xffff) {
        const length = Math.min(0xffff, data.length - offset);
        bytes.push(0, length & 0xff, length >> 8, ~length & 0xff, (~length >> 8) & 0xff);
        bytes.push(...data.subarray(offset, offset + length));
      }

      return bytes;
    };

    it("recovers a sync-flush stream spanning several deflate blocks", () => {
      // End with the empty stored block a sync flush writes. fflate's own
      // flush() does not produce this marker.
      const bytes = [...storedBlocks(large), 0, 0x00, 0x00, 0xff, 0xff];

      expect(filter.decode(new Uint8Array(bytes))).toEqual(large);
    });

    it("recovers the blocks before an invalid block type", () => {
      // 0x06: BFINAL 0, BTYPE 3, which is reserved and makes the decoder throw
      const bytes = [...storedBlocks(large), 0x06, 0xaa, 0xbb];

      const result = filter.decode(new Uint8Array(bytes));

      expect(result.length).toBeGreaterThan(250_000);
      expect(result).toEqual(large.subarray(0, result.length));
    });

    it("recovers everything when the Adler-32 checksum is missing", () => {
      const compressed = zlibSync(large);

      expect(filter.decode(compressed.subarray(0, compressed.length - 4))).toEqual(large);
    });

    it("recovers everything when the Adler-32 checksum is wrong", () => {
      const compressed = zlibSync(large);
      compressed[compressed.length - 1] ^= 0xff;

      expect(filter.decode(compressed)).toEqual(large);
    });

    it("recovers the leading part of a truncated stream", () => {
      const compressed = zlibSync(large);
      const result = filter.decode(compressed.subarray(0, Math.floor(compressed.length * 0.8)));

      expect(result.length).toBeGreaterThan(200_000);
      expect(result).toEqual(large.subarray(0, result.length));
    });

    it("recovers the data before corruption part way through", () => {
      const compressed = zlibSync(large);
      const middle = Math.floor(compressed.length / 2);

      for (let i = middle; i < middle + 50; i++) {
        compressed[i] ^= 0x5a;
      }

      const result = filter.decode(compressed);
      let intact = 0;

      while (intact < result.length && result[intact] === large[intact]) {
        intact++;
      }

      expect(intact).toBeGreaterThan(100_000);
    });

    it("decodes raw deflate data behind a corrupt zlib header", () => {
      const compressed = zlibSync(large);
      compressed[0] = 0x00;
      compressed[1] = 0x00;

      expect(filter.decode(compressed)).toEqual(large);
    });

    it("returns empty for truly corrupt data (lenient)", () => {
      // Random garbage that cannot be decompressed at all.
      // Returns empty rather than throwing — callers handle empty data gracefully.
      const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]);

      const result = filter.decode(garbage);

      expect(result).toEqual(new Uint8Array(0));
    });
  });

  describe("predictor support", () => {
    // Predictor tests would need proper test data
    // For now, just verify that params are passed through
    it("accepts params without predictor", async () => {
      const original = new TextEncoder().encode("Test");
      const compressed = zlibSync(original);

      // Empty params dict (would come from PDF)
      // For testing, we pass undefined
      const result = filter.decode(compressed, undefined);

      expect(new TextDecoder().decode(result)).toBe("Test");
    });
  });
});
