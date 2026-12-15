import { Op, type Operator } from "#src/content/operators";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfName } from "#src/objects/pdf-name";

const ALWAYS: ReadonlySet<string> = new Set([
  Op.SetGraphicsState,
  Op.SetFont,
  Op.DrawXObject,
  Op.PaintShading,
]);
const COLOR_SPACE: ReadonlySet<string> = new Set([
  Op.SetStrokingColorSpace,
  Op.SetNonStrokingColorSpace,
]);
const COLOR: ReadonlySet<string> = new Set([Op.SetStrokingColorN, Op.SetNonStrokingColorN]);
const PROPERTIES: ReadonlySet<string> = new Set([
  Op.BeginMarkedContentProps,
  Op.DesignateMarkedContentPointProps,
]);
const BUILT_IN_COLOR_SPACES = new Set(["DeviceGray", "DeviceRGB", "DeviceCMYK", "Pattern"]);

/**
 * True when an operator names a resource: a font, an XObject, a pattern.
 *
 * `createFormXObject()` and `createTilingPattern()` take no resources, so such
 * a name is one that the caller registered on a page. The stream must then
 * have no /Resources entry of its own: with one, a reader does not look at
 * the page, and the name is not found.
 */
export function usesNamedResource(operators: readonly Operator[]): boolean {
  return operators.some(({ op, operands }) => {
    const last = operands.at(-1);

    if (ALWAYS.has(op)) {
      return true;
    }

    if (COLOR_SPACE.has(op)) {
      return !(last instanceof PdfName && BUILT_IN_COLOR_SPACES.has(last.value));
    }

    if (COLOR.has(op)) {
      return last instanceof PdfName;
    }

    return PROPERTIES.has(op) && !(last instanceof PdfDict);
  });
}
