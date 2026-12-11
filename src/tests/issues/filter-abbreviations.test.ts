/**
 * Streams may name their filters with the abbreviations of the inline image
 * table (/Fl, /A85, ...). Other readers accept them in every stream.
 */

import { PDF } from "#src/api/pdf";
import { DecodeLimitError } from "#src/filters/decode-limit";
import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";

const enc = (text: string) => new TextEncoder().encode(text);

function buildPdf(contentDict: string, content: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (chunk: Uint8Array) => {
    parts.push(chunk);
    size += chunk.length;
  };

  push(enc("%PDF-1.7\n"));

  const objects: (Uint8Array | string)[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R " +
      "/Resources << /Font << /F1 5 0 R >> >> >>",
    new Uint8Array(),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  for (const [i, body] of objects.entries()) {
    offsets.push(size);
    push(enc(`${i + 1} 0 obj\n`));

    if (i === 3) {
      push(enc(`<< /Length ${content.length} ${contentDict} >>\nstream\n`));
      push(content);
      push(enc("\nendstream"));
    } else {
      push(enc(body as string));
    }

    push(enc("\nendobj\n"));
  }

  const xrefAt = size;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;

  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }

  push(
    enc(
      `${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    ),
  );

  const out = new Uint8Array(size);
  let at = 0;

  for (const chunk of parts) {
    out.set(chunk, at);
    at += chunk.length;
  }

  return out;
}

const TEXT = "BT /F1 12 Tf 20 100 Td (Hello Flate) Tj ET";

describe("abbreviated filter names", () => {
  it("extracts text from a content stream tagged /Fl", async () => {
    const pdf = await PDF.load(buildPdf("/Filter /Fl", zlibSync(enc(TEXT))));

    expect(pdf.getPage(0)?.extractText().text).toContain("Hello Flate");
  });

  it("extracts text from a content stream tagged [/AHx /Fl]", async () => {
    const hex = [...zlibSync(enc(TEXT))]
      .map(b => b.toString(16).padStart(2, "0"))
      .join("")
      .concat(">");
    const pdf = await PDF.load(buildPdf("/Filter [/AHx /Fl]", enc(hex)));

    expect(pdf.getPage(0)?.extractText().text).toContain("Hello Flate");
  });

  it("keeps the stream decodable after a save", async () => {
    const pdf = await PDF.load(buildPdf("/Filter /Fl", zlibSync(enc(TEXT))));
    const saved = await PDF.load(await pdf.save());

    expect(saved.getPage(0)?.extractText().text).toContain("Hello Flate");
  });

  it("applies maxDecodedStreamBytes", async () => {
    const big = zlibSync(enc(`${" ".repeat(4096)}${TEXT}`));
    const pdf = await PDF.load(buildPdf("/Filter /Fl", big), { maxDecodedStreamBytes: 1024 });

    expect(() => pdf.getPage(0)?.extractText()).toThrow(DecodeLimitError);
  });
});
