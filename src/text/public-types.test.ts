import type {
  BoundingBox,
  ExtractedChar,
  ExtractedTextLine,
  ExtractTextOptions,
  FindTextOptions,
  PageText,
  PDF,
  PDFPage,
  TextMatch,
  TextSpan,
} from "#src/index";
import { describe, expectTypeOf, it } from "vitest";

// Enforced by `bun run typecheck`: dropping an export breaks the import above.
describe("public text types", () => {
  it("match PDF.findText", () => {
    expectTypeOf<PDF["findText"]>().returns.toEqualTypeOf<TextMatch[]>();
    expectTypeOf<PDF["findText"]>().parameter(1).toEqualTypeOf<FindTextOptions | undefined>();
    expectTypeOf<TextMatch["bbox"]>().toEqualTypeOf<BoundingBox>();
    expectTypeOf<TextMatch["charBoxes"]>().toEqualTypeOf<BoundingBox[]>();
  });

  it("match PDFPage.findText", () => {
    expectTypeOf<PDFPage["findText"]>().returns.toEqualTypeOf<TextMatch[]>();
    expectTypeOf<PDFPage["findText"]>().parameter(1).toEqualTypeOf<FindTextOptions | undefined>();
  });

  it("match extractText results", () => {
    expectTypeOf<PDF["extractText"]>().returns.toEqualTypeOf<PageText[]>();
    expectTypeOf<PDFPage["extractText"]>().returns.toEqualTypeOf<PageText>();
    expectTypeOf<PDFPage["extractText"]>()
      .parameter(0)
      .toEqualTypeOf<ExtractTextOptions | undefined>();
    expectTypeOf<PageText["lines"]>().toEqualTypeOf<ExtractedTextLine[]>();
    expectTypeOf<ExtractedTextLine["spans"]>().toEqualTypeOf<TextSpan[]>();
    expectTypeOf<TextSpan["chars"]>().toEqualTypeOf<ExtractedChar[]>();
    expectTypeOf<ExtractedChar["bbox"]>().toEqualTypeOf<BoundingBox>();
  });
});
