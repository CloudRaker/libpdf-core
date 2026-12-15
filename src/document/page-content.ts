/**
 * Changes to the content of a page.
 */

import type { ObjectRegistry } from "#src/document/object-registry";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";

const encoder = new TextEncoder();

/**
 * Append `newContent` after the content of `page`, with that content between
 * `q` and `Q` so that its graphics state does not reach the new content.
 *
 * A page with no content gets `newContent` alone: a `Q` with no `q` before it
 * is an error.
 */
export function appendPageContent(
  registry: ObjectRegistry,
  page: PdfDict,
  newContent: Uint8Array,
): void {
  // Not resolved: the entry stays a reference in the new array
  const existing = page.get("Contents");

  if (!existing) {
    page.set("Contents", registry.register(new PdfStream(new PdfDict(), newContent)));

    return;
  }

  const prefix = registry.register(new PdfStream(new PdfDict(), encoder.encode("q\n")));
  const suffixBytes = new Uint8Array(2 + newContent.length);

  suffixBytes.set(encoder.encode("Q\n"));
  suffixBytes.set(newContent, 2);

  const suffix = registry.register(new PdfStream(new PdfDict(), suffixBytes));

  // A reference to an array of streams must not go into the new array as it is:
  // an array in /Contents holds streams only
  const resolved = existing instanceof PdfRef ? registry.resolve(existing) : existing;

  if (resolved instanceof PdfArray) {
    const streams: PdfRef[] = [];

    for (let i = 0; i < resolved.length; i++) {
      const item = resolved.at(i);

      if (item instanceof PdfRef) {
        streams.push(item);
      }
    }

    page.set("Contents", PdfArray.of(prefix, ...streams, suffix));

    return;
  }

  page.set("Contents", PdfArray.of(prefix, existing, suffix));
}
