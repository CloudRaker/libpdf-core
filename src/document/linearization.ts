/**
 * Linearization detection and handling.
 *
 * Linearized PDFs are optimized for byte-serving (show first page
 * before downloading entire file). An incremental update appended to one
 * is valid: readers then ignore the linearization, since the file length
 * no longer matches /L. A full save writes the file without it.
 */

import { rethrowIfFatal } from "#src/helpers/errors";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfNumber } from "#src/objects/pdf-number";
import type { PdfObject } from "#src/objects/pdf-object";
import { PdfRef } from "#src/objects/pdf-ref";
import type { XRefEntry } from "#src/parser/xref-parser";

/**
 * Linearization dictionary parameters.
 *
 * Per PDF 1.7 spec, Annex F.
 */
export interface LinearizationParams {
  /** Linearization version (always 1.0) */
  version: number;

  /** Total file length */
  fileLength: number;

  /** Primary hint stream offset */
  hintOffset: number;

  /** Primary hint stream length */
  hintLength: number;

  /** First page object number */
  firstPage: number;

  /** End of first page offset */
  endOfFirstPage: number;

  /** Number of pages */
  pageCount: number;

  /** Offset to main XRef */
  mainXRefOffset: number;
}

/**
 * Check if a dictionary is a linearization dictionary.
 *
 * The linearization dict is typically the first object in the file
 * and contains a /Linearized key with value 1.
 *
 * @param dict - The dictionary to check
 * @returns True if this is a linearization dictionary
 */
export function isLinearizationDict(dict: PdfDict): boolean {
  const linearized = dict.getNumber("Linearized");

  return linearized !== undefined && linearized.value === 1;
}

/**
 * Check if a file is linearized: the object at the lowest offset is a
 * linearization dictionary whose /L equals the file length.
 *
 * An incremental update makes the file longer than /L, and it then no longer
 * counts as linearized (PDF 1.7, Annex F.2).
 */
export function isLinearizedDocument(
  xref: Map<number, XRefEntry>,
  fileLength: number,
  getObject: (ref: PdfRef) => PdfObject | null | undefined,
): boolean {
  let first: PdfRef | undefined;
  let firstOffset = Number.POSITIVE_INFINITY;

  // The linearization dictionary comes first in the file, but rarely has the lowest number
  for (const [objectNumber, entry] of xref) {
    if (entry.type === "uncompressed" && entry.offset < firstOffset) {
      first = PdfRef.of(objectNumber, entry.generation);
      firstOffset = entry.offset;
    }
  }

  if (!first) {
    return false;
  }

  try {
    const dict = getObject(first);

    return (
      dict instanceof PdfDict &&
      isLinearizationDict(dict) &&
      dict.getNumber("L")?.value === fileLength
    );
  } catch (error) {
    rethrowIfFatal(error);
    return false;
  }
}

/**
 * Parse linearization parameters from a linearization dictionary.
 *
 * @param dict - The linearization dictionary
 * @returns The parsed parameters, or null if invalid
 */
export function parseLinearizationDict(dict: PdfDict): LinearizationParams | null {
  // Required fields
  const version = dict.getNumber("Linearized")?.value;
  const fileLength = dict.getNumber("L")?.value;
  const firstPage = dict.getNumber("O")?.value;
  const endOfFirstPage = dict.getNumber("E")?.value;
  const pageCount = dict.getNumber("N")?.value;
  const mainXRefOffset = dict.getNumber("T")?.value;

  // Hint stream info (in /H array)
  const hintArray = dict.getArray("H");
  const hintOffset = hintArray?.at(0);
  const hintLength = hintArray?.at(1);

  if (
    version === undefined ||
    fileLength === undefined ||
    firstPage === undefined ||
    endOfFirstPage === undefined ||
    pageCount === undefined ||
    mainXRefOffset === undefined
  ) {
    return null;
  }

  return {
    version,
    fileLength,
    hintOffset: hintOffset && hintOffset instanceof PdfNumber ? hintOffset.value : 0,
    hintLength: hintLength && hintLength instanceof PdfNumber ? hintLength.value : 0,
    firstPage,
    endOfFirstPage,
    pageCount,
    mainXRefOffset,
  };
}
