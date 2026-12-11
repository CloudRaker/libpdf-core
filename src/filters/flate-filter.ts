import { concatBytes } from "#src/helpers/buffer";
import { rethrowIfFatal } from "#src/helpers/errors";
import type { PdfDict } from "#src/objects/pdf-dict";
import { Inflate, Unzlib, unzlibSync, zlibSync } from "fflate";

import { DecodeLimitError } from "./decode-limit";
import type { Filter } from "./filter";
import { applyPredictor } from "./predictor";

const RECOVERY_SLICE = 16_384;

// Deflate expands a slice at most about 1032 times, so a limited decode
// allocates at most about 1 MB past its limit before it stops.
const LIMITED_SLICE = 1024;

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

  decode(data: Uint8Array, params?: PdfDict, maxOutput = Infinity): Uint8Array {
    const decompressed = this.inflate(data, maxOutput);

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

  private inflate(data: Uint8Array, maxOutput: number): Uint8Array {
    // Fast path: well-formed streams. fflate does not verify the Adler-32.
    // With a limit, inflate in slices and stop at the limit.
    try {
      return Number.isFinite(maxOutput) ? this.inflateLimited(data, maxOutput) : unzlibSync(data);
    } catch (error) {
      rethrowIfFatal(error);
      // Fall through to the recovery path below.
    }

    // Slow path: recover partial output from malformed streams.
    //
    // 1. Sync-flush terminated streams: PDFium and others end the stream
    //    with 00 00 FF FF and no final block.
    // 2. Truncated data, or corrupt data part way through.
    // 3. A corrupt zlib header: retry as raw deflate, as PDFBox does.
    const recovered = this.inflatePartial(data, false, maxOutput);

    if (recovered.length > 0) {
      return recovered;
    }

    if (data.length > 2) {
      const raw = this.inflatePartial(data.subarray(2), true, maxOutput);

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
  private inflatePartial(data: Uint8Array, raw: boolean, maxOutput: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    const onData = collect(chunks, maxOutput);
    const stream = raw ? new Inflate(onData) : new Unzlib(onData);
    const slice = Number.isFinite(maxOutput) ? LIMITED_SLICE : RECOVERY_SLICE;

    try {
      // fflate calls onData only after a push returns, so an error would
      // drop everything decoded in that push. Slices limit the loss.
      for (let offset = 0; offset < data.length; offset += slice) {
        stream.push(data.subarray(offset, offset + slice), false);
      }
    } catch (error) {
      rethrowIfFatal(error);
      // Keep whatever was produced
    }

    return concatBytes(chunks);
  }

  /** The fast path with a limit: the output of unzlibSync, in slices. */
  private inflateLimited(data: Uint8Array, maxOutput: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    const stream = new Unzlib(collect(chunks, maxOutput));

    for (let offset = 0; offset < data.length; offset += LIMITED_SLICE) {
      stream.push(
        data.subarray(offset, offset + LIMITED_SLICE),
        offset + LIMITED_SLICE >= data.length,
      );
    }

    if (data.length === 0) {
      stream.push(data, true);
    }

    return concatBytes(chunks);
  }
}

/** An fflate data handler that keeps each chunk, and stops when the output passes `maxOutput`. */
function collect(chunks: Uint8Array[], maxOutput: number): (chunk: Uint8Array) => void {
  let length = 0;

  return chunk => {
    length += chunk.length;

    if (length > maxOutput) {
      throw new DecodeLimitError(maxOutput);
    }

    chunks.push(chunk);
  };
}
