import { DecodeLimitError } from "#src/filters/decode-limit";

/** The errors that no lenient catch may hide. */
const FATAL_ERRORS: (abstract new (...args: never[]) => Error)[] = [DecodeLimitError];

/**
 * Throws `error` again when it is fatal (see FATAL_ERRORS).
 *
 * Call it first in a lenient catch, so that a recovery path never hides a
 * fatal error.
 */
export function rethrowIfFatal(error: unknown): void {
  if (FATAL_ERRORS.some(errorClass => error instanceof errorClass)) {
    throw error;
  }
}
