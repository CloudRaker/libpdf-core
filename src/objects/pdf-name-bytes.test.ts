import { PDF } from "#src/api/pdf";
import { ContentStreamParser } from "#src/content/parsing/content-stream-parser";
import { ContentStreamSerializer } from "#src/content/parsing/content-stream-serializer";
import { ByteWriter } from "#src/io/byte-writer";
import { Scanner } from "#src/io/scanner";
import { TokenReader } from "#src/parser/token-reader";
import { describe, expect, it } from "vitest";

import { PdfDict } from "./pdf-dict";
import { PdfName } from "./pdf-name";
import { PdfRef } from "./pdf-ref";
import { PdfStream } from "./pdf-stream";

const latin1 = (text: string) => Uint8Array.from(text, char => char.charCodeAt(0));
const asLatin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/** The first token of `source`, which must be a name. */
function readName(source: string): PdfName {
  const token = new TokenReader(new Scanner(latin1(source))).nextToken();

  if (token.type !== "name") {
    throw new Error(`not a name: ${source}`);
  }

  return token.name;
}

function write(name: PdfName): string {
  const writer = new ByteWriter();

  name.toBytes(writer);

  return asLatin1(writer.toBytes());
}

/** A one-page file with a checkbox (on-state `onState`) and a font resource `fontName`. */
function formFile(onState: string, fontName: string): Uint8Array {
  const content = `BT /${fontName} 12 Tf 10 10 Td (Hello) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] /Resources << /Font << /${fontName} 6 0 R >> >> /Contents 7 0 R >>`,
    `<< /FT /Btn /T (c) /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /P 3 0 R /V /Off /AS /Off /AP << /N << /${onState} 5 0 R /Off 5 0 R >> >> >>`,
    "<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 0 >>\nstream\n\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];

  let file = "%PDF-1.7\n";
  const offsets: number[] = [];

  objects.forEach((body, i) => {
    offsets.push(file.length);
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xref = file.length;

  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  file += offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return latin1(file);
}

describe("name bytes", () => {
  it("reads one character for each byte", () => {
    expect(readName("/#CB#CE#CC#E5 ").bytes).toEqual(latin1("\xcb\xce\xcc\xe5"));
    expect(readName("/F\xe9 ").bytes).toEqual(latin1("F\xe9"));
    expect(readName("/F\xc3\xa9 ").bytes).toEqual(latin1("F\xc3\xa9"));
  });

  it("reads a raw and an escaped spelling of one name as the same name", () => {
    expect(readName("/F#E9 ")).toBe(readName("/F\xe9 "));
  });

  it("writes each name with the bytes it was read with", () => {
    // SimSun in GBK, a Latin-1 byte, UTF-8 bytes
    expect(write(readName("/#CB#CE#CC#E5 "))).toBe("/#CB#CE#CC#E5");
    expect(write(readName("/F\xe9 "))).toBe("/F#E9");
    expect(write(readName("/F\xc3\xa9 "))).toBe("/F#C3#A9");
  });

  it("writes each escape with two hex digits", () => {
    expect(write(PdfName.of("A\tB"))).toBe("/A#09B");
  });

  it("writes non-ASCII text as its UTF-8 bytes", () => {
    expect(write(PdfName.of("Café"))).toBe("/Caf#C3#A9");
    expect(PdfName.of("F中").bytes).toEqual(latin1("F\xe4\xb8\xad"));
    expect(write(PdfName.of("F中"))).toBe("/F#E4#B8#AD");
    expect(PdfName.of("Café")).toBe(PdfName.fromBytes(latin1("Caf\xc3\xa9")));
  });

  it("gives the text of a name, or its bytes when they are not UTF-8", () => {
    expect(PdfName.fromBytes(latin1("Caf\xc3\xa9")).text).toBe("Café");
    expect(PdfName.fromBytes(latin1("F\xe9")).text).toBe("F\xe9");
    expect(PdfName.fromBytes(latin1("Yes")).text).toBe("Yes");
  });

  it("gives the escaped form to write into content, for any name", () => {
    expect(PdfName.of("F1").escaped).toBe("F1");
    expect(PdfName.of("A B").escaped).toBe("A#20B");
    expect(PdfName.of("Café").escaped).toBe("Caf#C3#A9");
    expect(PdfName.fromBytes(latin1("\xcb\xce")).escaped).toBe("#CB#CE");
  });

  it("returns a copy of the bytes, so that a shared name cannot change", () => {
    const name = PdfName.of("Shared");

    name.bytes[0] = 0;

    expect(name.text).toBe("Shared");
    expect(name.bytes).toEqual(latin1("Shared"));
  });

  it("keeps bytes and text apart for a name made from text", () => {
    const name = PdfName.of("Café");

    expect(name.text).toBe("Café");
    expect(name.bytes).toEqual(latin1("Caf\xc3\xa9"));
    expect(PdfName.of(name.text)).toBe(name);
  });

  it("keeps the bytes of a resource name through a content stream", () => {
    const { operations } = new ContentStreamParser(latin1("/F\xe9 12 Tf")).parse();

    expect(asLatin1(ContentStreamSerializer.serialize(operations)).trim()).toBe("/F#E9 12 Tf");
  });

  it("keeps a GBK font name through load and save", async () => {
    const gbk = PdfName.fromBytes(latin1("\xcb\xce\xcc\xe5"));
    const pdf = PDF.create();
    const page = pdf.addPage();

    page.dict.set(
      "Resources",
      PdfDict.of({
        Font: new PdfDict([
          [
            gbk,
            PdfDict.of({
              Type: PdfName.of("Font"),
              Subtype: PdfName.of("Type1"),
              BaseFont: PdfName.of("Helvetica"),
            }),
          ],
        ]),
      }),
    );

    for (const incremental of [false, true]) {
      const saved = await pdf.save({ incremental });

      expect(asLatin1(saved)).toContain("/#CB#CE#CC#E5");

      const reloaded = await PDF.load(saved);
      const resources = reloaded
        .getPage(0)
        ?.dict.getDict("Resources", ref => reloaded.getObject(ref));
      const fonts = resources?.getDict("Font", ref => reloaded.getObject(ref));

      expect(fonts?.has(gbk)).toBe(true);
    }
  });

  it("reports a UTF-8 font name as text", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage();

    page.dict.set(
      "Resources",
      PdfDict.of({
        Font: PdfDict.of({
          F1: PdfDict.of({
            Type: PdfName.of("Font"),
            Subtype: PdfName.of("Type1"),
            BaseFont: PdfName.of("宋体"),
            Encoding: PdfName.of("WinAnsiEncoding"),
          }),
        }),
      }),
    );
    page.dict.set(
      "Contents",
      pdf.context.registry.register(
        new PdfStream(new PdfDict(), latin1("BT /F1 12 Tf 50 700 Td (Hi) Tj ET")),
      ),
    );

    const reloaded = await PDF.load(await pdf.save());
    const span = reloaded.getPage(0)?.extractText().lines[0]?.spans[0];

    expect(span?.text).toBe("Hi");
    expect(span?.fontName).toBe("宋体");
  });

  it("finds a font with a GBK resource name for text extraction", async () => {
    const pdf = await PDF.load(formFile("Yes", "#CB#CE#CC#E5"));

    expect(pdf.getPage(0)?.extractText().text).toContain("Hello");
  });

  for (const [label, onState, bytes, text] of [
    ["a UTF-8", "Caf#C3#A9", "Caf\xc3\xa9", "Café"],
    ["a non-UTF-8", "#E9", "\xe9", "\xe9"],
  ] as const) {
    it(`keeps ${label} checkbox on-state when it checks the box`, async () => {
      const pdf = await PDF.load(formFile(onState, "F1"));
      const checkbox = pdf.getForm()?.getCheckbox("c");

      expect(checkbox?.getOnValue()).toBe(text);

      checkbox?.check();

      const reloaded = await PDF.load(await pdf.save());
      const field = reloaded.getObject(PdfRef.of(4, 0));

      expect(field).toBeInstanceOf(PdfDict);
      expect((field as PdfDict).getName("V")?.bytes).toEqual(latin1(bytes));
      expect((field as PdfDict).getName("AS")?.bytes).toEqual(latin1(bytes));

      const reloadedBox = reloaded.getForm()?.getCheckbox("c");

      expect(reloadedBox?.getValue()).toBe(text);
      expect(reloadedBox?.getWidgets()[0]?.getNormalAppearance()).not.toBeNull();
    });
  }
});
