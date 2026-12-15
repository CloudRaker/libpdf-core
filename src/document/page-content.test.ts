import { ObjectRegistry } from "#src/document/object-registry";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { describe, expect, it } from "vitest";

import { appendPageContent } from "./page-content";

const bytes = (text: string) => new TextEncoder().encode(text);

/** The text of each stream in /Contents, in order */
function contents(registry: ObjectRegistry, page: PdfDict): string[] {
  const entry = page.get("Contents");
  const items =
    entry instanceof PdfArray
      ? Array.from({ length: entry.length }, (_, i) => entry.at(i))
      : [entry];

  return items.map(item => {
    const stream = item instanceof PdfRef ? registry.resolve(item) : item;

    if (!(stream instanceof PdfStream)) {
      throw new Error("not a stream");
    }

    return new TextDecoder().decode(stream.data);
  });
}

describe("appendPageContent", () => {
  it("writes no Q on a page that has no content", () => {
    const registry = new ObjectRegistry();
    const page = new PdfDict();

    appendPageContent(registry, page, bytes("/X Do\n"));

    expect(contents(registry, page)).toEqual(["/X Do\n"]);
  });

  it("puts a single stream between q and Q", () => {
    const registry = new ObjectRegistry();
    const existing = registry.register(new PdfStream(new PdfDict(), bytes("0 0 m\n")));
    const page = PdfDict.of({ Contents: existing });

    appendPageContent(registry, page, bytes("/X Do\n"));

    expect(contents(registry, page)).toEqual(["q\n", "0 0 m\n", "Q\n/X Do\n"]);
  });

  it("opens a reference to an array of streams", () => {
    const registry = new ObjectRegistry();
    const first = registry.register(new PdfStream(new PdfDict(), bytes("a\n")));
    const second = registry.register(new PdfStream(new PdfDict(), bytes("b\n")));
    const page = PdfDict.of({ Contents: registry.register(PdfArray.of(first, second)) });

    appendPageContent(registry, page, bytes("/X Do\n"));

    expect(contents(registry, page)).toEqual(["q\n", "a\n", "b\n", "Q\n/X Do\n"]);
  });
});
