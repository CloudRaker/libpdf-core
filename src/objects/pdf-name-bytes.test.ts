import { PDF } from "#src/api/pdf";
import { ContentStreamParser } from "#src/content/parsing/content-stream-parser";
import { ContentStreamSerializer } from "#src/content/parsing/content-stream-serializer";
import { ops } from "#src/index";
import { ByteWriter } from "#src/io/byte-writer";
import { Scanner } from "#src/io/scanner";
import { TokenReader } from "#src/parser/token-reader";
import { loadFixture } from "#src/test-utils";
import { describe, expect, it } from "vitest";

import { PdfDict } from "./pdf-dict";
import { PdfName } from "./pdf-name";
import { PdfRef } from "./pdf-ref";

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

  describe("font resource name that is not plain ASCII", () => {
    // fixtures/text/names: one page, "Hello" in Helvetica under the given resource name
    const FILES = [
      ["GBK", "font-key-gbk.pdf", "\xcb\xce\xcc\xe5", "/#CB#CE#CC#E5"],
      ["Latin-1", "font-key-latin1.pdf", "F\xe9", "/F#E9"],
      ["delimiter", "font-key-delimiter.pdf", "F(", "/F#28"],
      ["UTF-8", "font-key-utf8.pdf", "F\xe5\xae\x8b", "/F#E5#AE#8B"],
    ] as const;

    const fontsOf = (pdf: PDF) =>
      pdf
        .getPage(0)
        ?.dict.getDict("Resources", ref => pdf.getObject(ref))
        ?.getDict("Font", ref => pdf.getObject(ref));

    it.each(FILES)("%s: text extraction finds the font", async (_, file) => {
      const pdf = await PDF.load(await loadFixture("text", `names/${file}`));

      expect(pdf.getPage(0)?.extractText().text).toContain("Hello");
    });

    it.each(FILES)("%s: a save keeps the bytes of the name", async (_, file, bytes, written) => {
      for (const incremental of [false, true]) {
        const pdf = await PDF.load(await loadFixture("text", `names/${file}`));
        const key = PdfName.fromBytes(latin1(bytes));

        expect(fontsOf(pdf)?.has(key)).toBe(true);

        // Rewrite the page, and with it the font dictionary that holds the name
        pdf.getPage(0)?.dict.set("Touched", PdfName.of("Yes"));

        const saved = await pdf.save({ incremental });
        const reloaded = await PDF.load(saved);

        expect(asLatin1(saved)).toContain(`${written} `);
        expect(fontsOf(reloaded)?.has(key)).toBe(true);
        expect(reloaded.getPage(0)?.extractText().text).toContain("Hello");
      }
    });

    it.each(FILES)("%s: new text in the same font is found again", async (_, file) => {
      const pdf = await PDF.load(await loadFixture("text", `names/${file}`));

      pdf.getPage(0)?.drawText("World", { font: "Helvetica", x: 20, y: 100, size: 12 });

      const text = (await PDF.load(await pdf.save())).getPage(0)?.extractText().text;

      expect(text).toContain("Hello");
      expect(text).toContain("World");
    });

    it("reports a UTF-8 font name as text", async () => {
      const pdf = await PDF.load(await loadFixture("text", "names/font-key-utf8.pdf"));
      const span = pdf.getPage(0)?.extractText().lines[0]?.spans[0];

      expect(span?.text).toBe("Hello");
      expect(span?.fontName).toBe("宋体");
    });
  });

  describe("checkbox on-state that is not plain ASCII", () => {
    // fixtures/forms/names: one checkbox "c" with the given on-state
    it.each([
      ["UTF-8", "checkbox-state-utf8.pdf", "Caf\xc3\xa9", "Café"],
      ["Latin-1", "checkbox-state-latin1.pdf", "\xe9", "\xe9"],
    ] as const)(
      "%s: checking the box keeps the bytes of the state",
      async (_, file, bytes, text) => {
        const pdf = await PDF.load(await loadFixture("forms", `names/${file}`));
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
      },
    );
  });

  describe("drawing helpers", () => {
    it("write a name given as text with the escapes it needs", () => {
      expect(ops.setFont("F1", 12).toString()).toBe("/F1 12 Tf");
      expect(ops.setFont("/F1", 12).toString()).toBe("/F1 12 Tf");
      expect(ops.setFont("My Font", 12).toString()).toBe("/My#20Font 12 Tf");
      expect(ops.setFont("Café", 12).toString()).toBe("/Caf#C3#A9 12 Tf");
    });

    it("write a name object with its bytes", () => {
      expect(ops.setFont(PdfName.fromBytes(latin1("F\xe9")), 12).toString()).toBe("/F#E9 12 Tf");
    });
  });
});
