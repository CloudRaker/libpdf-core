import { PDF } from "#src/api/pdf";
import { DecodeLimitError } from "#src/filters/decode-limit";
import { PdfName } from "#src/objects/pdf-name";
import type { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { loadFixture } from "#src/test-utils";
import { zlibSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";

const MB = 1024 * 1024;

// A cross-reference stream and an object stream.
let xrefStreamFile: Uint8Array;
// A page whose content stream decodes to 4 MB of spaces.
let bombFile: Uint8Array;
let bombRef: PdfRef;

beforeAll(async () => {
  xrefStreamFile = await loadFixture("text", "variety/pdf-lib-standard-fonts.pdf");

  const doc = PDF.create();
  const page = doc.addPage();
  const content = zlibSync(new Uint8Array(4 * MB).fill(0x20));

  bombRef = doc.register(new PdfStream([["Filter", PdfName.of("FlateDecode")]], content));
  page.dict.set("Contents", bombRef);
  bombFile = await doc.save();
});

const bomb = (doc: PDF) => doc.getObject(bombRef) as PdfStream;

describe("LoadOptions.maxDecodedStreamBytes", () => {
  it("changes nothing with no limit", async () => {
    const doc = await PDF.load(bombFile);

    expect(bomb(doc).getDecodedData().length).toBe(4 * MB);
  });

  it("stops a later decode of a stream of the document", async () => {
    const doc = await PDF.load(bombFile, { maxDecodedStreamBytes: MB });

    expect(() => bomb(doc).getDecodedData()).toThrow(DecodeLimitError);
  });

  it("does not let text extraction hide the error", async () => {
    const doc = await PDF.load(bombFile, { maxDecodedStreamBytes: MB });

    expect(() => doc.getPage(0)?.extractText()).toThrow(DecodeLimitError);
  });

  it("fails the load when the cross-reference or object stream passes the limit, with no recovery", async () => {
    await expect(PDF.load(xrefStreamFile, { maxDecodedStreamBytes: 16 })).rejects.toThrow(
      DecodeLimitError,
    );
    await expect(PDF.load(xrefStreamFile)).resolves.toBeInstanceOf(PDF);
  });

  it("keeps the limit after reload()", async () => {
    const doc = await PDF.load(bombFile, { maxDecodedStreamBytes: MB });

    await doc.reload(bombFile);

    expect(() => bomb(doc).getDecodedData()).toThrow(DecodeLimitError);
  });

  it("refuses a limit that is not a number of bytes", async () => {
    await expect(PDF.load(bombFile, { maxDecodedStreamBytes: -1 })).rejects.toThrow(RangeError);
  });
});

describe("PDF.decodedBytes", () => {
  it("adds the output of each decode, for each document", async () => {
    const [a, b] = await Promise.all([PDF.load(bombFile), PDF.load(bombFile)]);
    const start = a.decodedBytes;

    bomb(a).getDecodedData();
    bomb(a).getDecodedData();

    expect(a.decodedBytes - start).toBe(8 * MB);
    expect(b.decodedBytes).toBe(start);
  });

  it("counts the cross-reference and object streams of a load", async () => {
    const doc = await PDF.load(xrefStreamFile);

    expect(doc.decodedBytes).toBeGreaterThan(0);
  });
});
