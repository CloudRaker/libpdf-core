/**
 * Thrown when a stream decodes to more than `LoadOptions.maxDecodedStreamBytes`.
 *
 * The library never recovers from this error: a load, an object read and a
 * text extraction stop with it.
 */
export class DecodeLimitError extends Error {
  /** The limit, in bytes. */
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`A stream decodes to more than ${maxBytes} bytes, the limit for one stream`);
    this.name = "DecodeLimitError";
    this.maxBytes = maxBytes;
  }
}

/** @internal The decode limit and the decoded byte count of one document. Each stream of the document holds the same object. */
export interface DecodeState {
  readonly maxStreamBytes: number;
  decodedBytes: number;
}

/** @internal A new DecodeState. */
export function createDecodeState(maxStreamBytes: number = Infinity): DecodeState {
  if (!(maxStreamBytes >= 0)) {
    throw new RangeError(`maxDecodedStreamBytes must be a number of bytes, got ${maxStreamBytes}`);
  }

  return { maxStreamBytes, decodedBytes: 0 };
}
