import { concatBytes } from "#src/helpers/buffer";
import type { PdfDict } from "#src/objects/pdf-dict";
import pako from "pako";

import type { Filter } from "./filter";
import { applyPredictor } from "./predictor";

/**
 * FlateDecode filter - zlib/deflate compression.
 *
 * This is the most common filter in modern PDFs. Uses pako for
 * decompression and includes fallback handling for malformed streams.
 *
 * Some PDF generators (notably PDFium) produce zlib streams terminated
 * with a sync-flush marker (00 00 FF FF) instead of a proper final
 * block and Adler-32 checksum. Standard `pako.inflate()` returns
 * `undefined` for these streams. We detect this case and recover
 * the decompressed data from pako's internal state.
 *
 * Supports Predictor parameter for PNG/TIFF prediction algorithms.
 */
export class FlateFilter implements Filter {
  readonly name = "FlateDecode";

  decode(data: Uint8Array, params?: PdfDict): Uint8Array {
    const decompressed = this.inflate(data);

    // Apply predictor if specified
    if (params) {
      const predictor = params.getNumber("Predictor")?.value ?? 1;

      if (predictor > 1) {
        return applyPredictor(decompressed, params);
      }
    }

    return decompressed;
  }

  encode(data: Uint8Array, _params?: PdfDict): Uint8Array {
    // Use default compression level (6)
    // Returns zlib format with header
    return pako.deflate(data);
  }

  /**
   * Decompress zlib data with fallback for sync-flush terminated streams.
   *
   * pako.inflate() returns undefined (instead of throwing) when the
   * zlib stream ends with a sync-flush marker (00 00 FF FF) and lacks
   * a proper final deflate block. This is technically invalid per the
   * zlib spec but common in practice — PDFium and other generators
   * produce these streams.
   *
   * When this happens, we use pako's Inflate class directly and
   * extract whatever data was successfully decompressed from its
   * internal output buffer.
   */
  private inflate(data: Uint8Array): Uint8Array {
    // Fast path: standard inflate handles well-formed streams
    try {
      const result = pako.inflate(data);

      if (result !== undefined) {
        return result;
      }
    } catch {
      // pako throws on invalid headers, corrupt data, etc.
      // Fall through to the recovery path below.
    }

    // Slow path: recover partial output from malformed streams.
    //
    // 1. Sync-flush terminated streams (pako.inflate returns undefined):
    //    PDFium and others end the stream with 00 00 FF FF and no final block.
    // 2. Truncated data or a bad Adler-32 (pako.inflate throws).
    // 3. A corrupt zlib header: retry as raw deflate, as PDFBox does.
    const recovered = this.inflatePartial(data, false);

    if (recovered.length > 0) {
      return recovered;
    }

    if (data.length > 2) {
      const raw = this.inflatePartial(data.subarray(2), true);

      if (raw.length > 0) {
        return raw;
      }
    }

    // No data could be recovered. Return empty rather than throwing to
    // stay lenient with malformed PDFs — callers (font parsers, content
    // stream extractors) already handle empty data gracefully.
    return new Uint8Array(0);
  }

  /**
   * Inflate without finalization and return everything produced before the
   * data ran out or an error stopped the decoder.
   */
  private inflatePartial(data: Uint8Array, raw: boolean): Uint8Array {
    const inf = new pako.Inflate({ raw });
    const chunks: Uint8Array[] = [];

    // pako drops its own chunk list when the stream ends in an error
    inf.onData = chunk => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      chunks.push(chunk as Uint8Array);
    };

    try {
      inf.push(data, false);
    } catch {
      // Keep whatever was produced
    }

    // The buffer being filled when decoding stopped is not passed to onData.
    // `strm` exists at runtime but is not in pako's type definitions.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const { strm } = inf as unknown as {
      strm: { output: Uint8Array; next_out: number; total_out: number };
    };

    const pending = strm.total_out - chunks.reduce((sum, chunk) => sum + chunk.length, 0);

    if (pending > 0) {
      chunks.push(strm.output.subarray(strm.next_out - pending, strm.next_out));
    }

    return concatBytes(chunks);
  }
}
