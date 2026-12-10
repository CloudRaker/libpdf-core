import { concatBytes } from "#src/helpers/buffer";
import type { PdfDict } from "#src/objects/pdf-dict";
import { Inflate, Unzlib, unzlibSync, zlibSync } from "fflate";

import type { Filter } from "./filter";
import { applyPredictor } from "./predictor";

const RECOVERY_SLICE = 16_384;

/**
 * FlateDecode filter - zlib/deflate compression.
 *
 * This is the most common filter in modern PDFs. Uses fflate for
 * decompression and includes fallback handling for malformed streams.
 *
 * Some PDF generators (notably PDFium) produce zlib streams terminated
 * with a sync-flush marker (00 00 FF FF) instead of a proper final
 * block and Adler-32 checksum. `unzlibSync()` rejects these, so we
 * fall back to streaming inflation and keep whatever it produced.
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
    return zlibSync(data);
  }

  private inflate(data: Uint8Array): Uint8Array {
    // Fast path: well-formed streams. fflate does not verify the Adler-32.
    try {
      return unzlibSync(data);
    } catch {
      // Fall through to the recovery path below.
    }

    // Slow path: recover partial output from malformed streams.
    //
    // 1. Sync-flush terminated streams: PDFium and others end the stream
    //    with 00 00 FF FF and no final block.
    // 2. Truncated data, or corrupt data part way through.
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
    const chunks: Uint8Array[] = [];
    const onData = (chunk: Uint8Array) => chunks.push(chunk);
    const stream = raw ? new Inflate(onData) : new Unzlib(onData);

    try {
      // fflate calls onData only after a push returns, so an error would
      // drop everything decoded in that push. Slices limit the loss.
      for (let offset = 0; offset < data.length; offset += RECOVERY_SLICE) {
        stream.push(data.subarray(offset, offset + RECOVERY_SLICE), false);
      }
    } catch {
      // Keep whatever was produced
    }

    return concatBytes(chunks);
  }
}
