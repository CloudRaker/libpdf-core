/**
 * DrawingSurface - The drawing methods that a page and an appearance stream share.
 *
 * A subclass supplies the resources dictionary and the content sink. The
 * examples use a page. The same calls work on an `AppearanceSurface`.
 */

import type { Operator } from "#src/content/operators";
import {
  addResource,
  uniqueResourceName,
  type ResourceCategory,
} from "#src/document/page-attributes";
import {
  drawCircleOps,
  drawEllipseOps,
  drawLineOps,
  drawRectangleOps,
  setFillColor,
} from "#src/drawing/operations";
import { PathBuilder } from "#src/drawing/path-builder";
import type { PDFPattern, PDFShading } from "#src/drawing/resources/index";
import { PDFExtGState, PDFFormXObject } from "#src/drawing/resources/index";
import { serializeOperators } from "#src/drawing/serialize";
import { layoutJustifiedLine, layoutText, measureText } from "#src/drawing/text-layout";
import type {
  DrawCircleOptions,
  DrawEllipseOptions,
  DrawImageOptions,
  DrawLineOptions,
  DrawRectangleOptions,
  DrawSvgPathOptions,
  DrawTextOptions,
  FontInput,
} from "#src/drawing/types";
import { resolveRotationOrigin } from "#src/drawing/types";
import { EmbeddedFont } from "#src/fonts/embedded-font";
import {
  getEncodingForStandard14,
  getStandard14BasicMetrics,
  isStandard14Font,
  isWinAnsiStandard14,
} from "#src/fonts/standard-14";
import { concatBytes } from "#src/helpers/buffer";
import { black } from "#src/helpers/colors";
import { max } from "#src/helpers/math";
import {
  beginText,
  concatMatrix,
  endText,
  popGraphicsState,
  pushGraphicsState,
  setFont,
  setGraphicsState,
  setTextMatrix,
  showText,
} from "#src/helpers/operators";
import * as operatorHelpers from "#src/helpers/operators";
import type { PDFImage } from "#src/images/pdf-image";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfName } from "#src/objects/pdf-name";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfString } from "#src/objects/pdf-string";

import type { PDFContext } from "./pdf-context";
import type { PDFEmbeddedPage } from "./pdf-embedded-page";
import type { DrawPageOptions } from "./pdf-page";

/**
 * The drawing methods of `PDFPage`. Type a helper parameter as
 * `DrawingSurface` to draw on a page or on an `AppearanceSurface`.
 */
export abstract class DrawingSurface {
  /** Document context for registering objects */
  protected readonly ctx: PDFContext;

  /** Resource cache for deduplication - maps object refs to resource names */
  private _resourceCache: Map<PdfRef, string> = new Map();

  constructor(ctx: PDFContext) {
    this.ctx = ctx;
  }

  /** The Resources dictionary that the drawing methods add entries to. */
  abstract getResources(): PdfDict;

  protected abstract appendContent(content: string | Uint8Array): void;

  protected abstract prependContent(content: string | Uint8Array): void;

  /**
   * Draw an embedded page onto this page.
   *
   * The embedded page (created via `pdf.embedPage()`) is drawn as a Form XObject.
   * By default, it's drawn in the foreground (on top of existing content).
   * Use `{ background: true }` to draw behind existing content.
   *
   * @param embedded - The embedded page to draw
   * @param options - Drawing options (position, scale, rotate, opacity, background)
   *
   * @example
   * ```typescript
   * // Draw a watermark centered on each page
   * const watermark = await pdf.embedPage(watermarkPdf, 0);
   *
   * for (const page of await pdf.getPages()) {
   *   page.drawPage(watermark, {
   *     x: (page.width - watermark.width) / 2,
   *     y: (page.height - watermark.height) / 2,
   *     opacity: 0.5,
   *   });
   * }
   *
   * // Draw as a background
   * page.drawPage(letterhead, { background: true });
   *
   * // Draw rotated 45 degrees counter-clockwise (around position x, y)
   * page.drawPage(stamp, { x: 100, y: 100, rotate: 45, scale: 0.5 });
   *
   * // Draw rotated around the center of the embedded page
   * page.drawPage(stamp, { x: 100, y: 100, rotate: { angle: 45, origin: "center" }, scale: 0.5 });
   *
   * // Draw rotated around a custom point
   * page.drawPage(stamp, { x: 100, y: 100, rotate: { angle: 90, origin: { x: 200, y: 200 } } });
   * ```
   */
  drawPage(embedded: PDFEmbeddedPage, options: DrawPageOptions = {}): void {
    const x = options.x ?? 0;
    const y = options.y ?? 0;

    // Calculate scale
    let scaleX = options.scale ?? 1;
    let scaleY = options.scale ?? 1;

    if (options.width !== undefined) {
      scaleX = options.width / embedded.width;
    }

    if (options.height !== undefined) {
      scaleY = options.height / embedded.height;
    }

    // If only width or height specified, maintain aspect ratio
    if (options.width !== undefined && options.height === undefined) {
      scaleY = scaleX;
    } else if (options.height !== undefined && options.width === undefined) {
      scaleX = scaleY;
    }

    // Add XObject to resources
    const xobjectName = this.addXObjectResource(embedded.ref);

    // Build content stream operators
    const ops: Operator[] = [];
    ops.push(pushGraphicsState());

    // Set opacity if needed (via ExtGState)
    if (options.opacity !== undefined && options.opacity < 1) {
      const gsName = this.registerGraphicsState({
        fillOpacity: options.opacity,
        strokeOpacity: options.opacity,
      });
      ops.push(setGraphicsState(`/${gsName}`));
    }

    // Parse rotation options
    let rotateDegrees = 0;
    let rotateOriginX = x;
    let rotateOriginY = y;

    if (options.rotate !== undefined) {
      if (typeof options.rotate === "number") {
        // Simple number: rotate around (x, y)
        rotateDegrees = options.rotate;
      } else {
        // Rotation object with optional origin
        rotateDegrees = options.rotate.angle;

        // Calculate the actual rendered bounds for origin resolution
        const renderedWidth = embedded.width * scaleX;
        const renderedHeight = embedded.height * scaleY;
        const bounds = { x, y, width: renderedWidth, height: renderedHeight };
        const defaultOrigin = { x, y }; // Default: bottom-left corner (position)

        const origin = resolveRotationOrigin(options.rotate.origin, bounds, defaultOrigin);

        rotateOriginX = origin.x;
        rotateOriginY = origin.y;
      }
    }

    // Apply transformations
    if (rotateDegrees !== 0) {
      // With rotation: translate to rotation origin, rotate, translate back, then position and scale
      const radians = (rotateDegrees * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);

      // Translate to rotation origin
      ops.push(concatMatrix(1, 0, 0, 1, rotateOriginX, rotateOriginY));

      // Rotate
      ops.push(concatMatrix(cos, sin, -sin, cos, 0, 0));

      // Translate back from rotation origin to position, then adjust for BBox and scale
      const offsetX = x - rotateOriginX - embedded.box.x * scaleX;
      const offsetY = y - rotateOriginY - embedded.box.y * scaleY;

      ops.push(concatMatrix(scaleX, 0, 0, scaleY, offsetX, offsetY));
    } else {
      // No rotation: simple translate and scale
      const translateX = x - embedded.box.x * scaleX;
      const translateY = y - embedded.box.y * scaleY;

      ops.push(concatMatrix(scaleX, 0, 0, scaleY, translateX, translateY));
    }

    // Draw the XObject
    ops.push(operatorHelpers.paintXObject(xobjectName));

    ops.push(popGraphicsState());

    if (options.background) {
      this.prependOperators(ops);
    } else {
      this.appendOperators(ops);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Shape Drawing
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Draw a rectangle on the page.
   *
   * @example
   * ```typescript
   * // Filled rectangle
   * page.drawRectangle({
   *   x: 50, y: 500, width: 200, height: 100,
   *   color: rgb(0.95, 0.95, 0.95),
   * });
   *
   * // Stroked rectangle with rounded corners
   * page.drawRectangle({
   *   x: 50, y: 500, width: 200, height: 100,
   *   borderColor: rgb(0, 0, 0),
   *   borderWidth: 2,
   *   cornerRadius: 10,
   * });
   * ```
   */
  drawRectangle(options: DrawRectangleOptions): void {
    // Register graphics state for opacity if needed
    let gsName: string | undefined;

    if (options.opacity !== undefined || options.borderOpacity !== undefined) {
      gsName = this.registerGraphicsState({
        fillOpacity: options.opacity,
        strokeOpacity: options.borderOpacity,
      });
    }

    // Register patterns if provided
    const fillPatternName = options.pattern ? this.registerPattern(options.pattern) : undefined;
    const strokePatternName = options.borderPattern
      ? this.registerPattern(options.borderPattern)
      : undefined;

    // Calculate rotation center if rotating
    let rotate: { angle: number; originX: number; originY: number } | undefined;

    if (options.rotate) {
      const bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      const defaultOrigin = { x: options.x + options.width / 2, y: options.y + options.height / 2 };
      const origin = resolveRotationOrigin(options.rotate.origin, bounds, defaultOrigin);
      rotate = { angle: options.rotate.angle, originX: origin.x, originY: origin.y };
    }

    const ops = drawRectangleOps({
      x: options.x,
      y: options.y,
      width: options.width,
      height: options.height,
      fillColor: options.color,
      fillPatternName,
      strokeColor: options.borderColor,
      strokePatternName,
      strokeWidth: options.borderWidth,
      dashArray: options.borderDashArray,
      dashPhase: options.borderDashPhase,
      cornerRadius: options.cornerRadius,
      graphicsStateName: gsName ? `/${gsName}` : undefined,
      rotate,
    });

    this.appendOperators(ops);
  }

  /**
   * Draw a line on the page.
   *
   * @example
   * ```typescript
   * page.drawLine({
   *   start: { x: 50, y: 500 },
   *   end: { x: 550, y: 500 },
   *   color: rgb(0, 0, 0),
   *   thickness: 1,
   * });
   *
   * // Dashed line
   * page.drawLine({
   *   start: { x: 50, y: 450 },
   *   end: { x: 550, y: 450 },
   *   color: rgb(0, 0, 0),
   *   dashArray: [5, 3],
   * });
   * ```
   */
  drawLine(options: DrawLineOptions): void {
    // Register graphics state for opacity if needed
    let gsName: string | undefined;

    if (options.opacity !== undefined) {
      gsName = this.registerGraphicsState({ strokeOpacity: options.opacity });
    }

    const ops = drawLineOps({
      startX: options.start.x,
      startY: options.start.y,
      endX: options.end.x,
      endY: options.end.y,
      color: options.color ?? black,
      strokeWidth: options.thickness,
      dashArray: options.dashArray,
      dashPhase: options.dashPhase,
      lineCap: options.lineCap,
      graphicsStateName: gsName ? `/${gsName}` : undefined,
    });

    this.appendOperators(ops);
  }

  /**
   * Draw a circle on the page.
   *
   * @example
   * ```typescript
   * page.drawCircle({
   *   x: 300, y: 400,
   *   radius: 50,
   *   color: rgb(1, 0, 0),
   *   borderColor: rgb(0, 0, 0),
   *   borderWidth: 2,
   * });
   * ```
   */
  drawCircle(options: DrawCircleOptions): void {
    // Register graphics state for opacity if needed
    let gsName: string | undefined;

    if (options.opacity !== undefined || options.borderOpacity !== undefined) {
      gsName = this.registerGraphicsState({
        fillOpacity: options.opacity,
        strokeOpacity: options.borderOpacity,
      });
    }

    // Register patterns if provided
    const fillPatternName = options.pattern ? this.registerPattern(options.pattern) : undefined;
    const strokePatternName = options.borderPattern
      ? this.registerPattern(options.borderPattern)
      : undefined;

    const ops = drawCircleOps({
      cx: options.x,
      cy: options.y,
      radius: options.radius,
      fillColor: options.color,
      fillPatternName,
      strokeColor: options.borderColor,
      strokePatternName,
      strokeWidth: options.borderWidth,
      graphicsStateName: gsName ? `/${gsName}` : undefined,
    });

    this.appendOperators(ops);
  }

  /**
   * Draw an ellipse on the page.
   *
   * @example
   * ```typescript
   * page.drawEllipse({
   *   x: 300, y: 400,
   *   xRadius: 100,
   *   yRadius: 50,
   *   color: rgb(0, 0, 1),
   * });
   * ```
   */
  drawEllipse(options: DrawEllipseOptions): void {
    // Register graphics state for opacity if needed
    let gsName: string | undefined;

    if (options.opacity !== undefined || options.borderOpacity !== undefined) {
      gsName = this.registerGraphicsState({
        fillOpacity: options.opacity,
        strokeOpacity: options.borderOpacity,
      });
    }

    // Calculate rotation center if rotating
    let rotate: { angle: number; originX: number; originY: number } | undefined;

    if (options.rotate) {
      // Ellipse bounds: x,y is center, so bounds start at x - xRadius, y - yRadius
      const bounds = {
        x: options.x - options.xRadius,
        y: options.y - options.yRadius,
        width: options.xRadius * 2,
        height: options.yRadius * 2,
      };
      const defaultOrigin = { x: options.x, y: options.y }; // center
      const origin = resolveRotationOrigin(options.rotate.origin, bounds, defaultOrigin);
      rotate = { angle: options.rotate.angle, originX: origin.x, originY: origin.y };
    }

    // Register patterns if provided
    const fillPatternName = options.pattern ? this.registerPattern(options.pattern) : undefined;
    const strokePatternName = options.borderPattern
      ? this.registerPattern(options.borderPattern)
      : undefined;

    const ops = drawEllipseOps({
      cx: options.x,
      cy: options.y,
      rx: options.xRadius,
      ry: options.yRadius,
      fillColor: options.color,
      fillPatternName,
      strokeColor: options.borderColor,
      strokePatternName,
      strokeWidth: options.borderWidth,
      graphicsStateName: gsName ? `/${gsName}` : undefined,
      rotate,
    });

    this.appendOperators(ops);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Text Drawing
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Draw text on the page.
   *
   * For multiline text, set `maxWidth` to enable word wrapping.
   * Text containing `\n` will always create line breaks.
   *
   * @example
   * ```typescript
   * // Simple text
   * page.drawText("Hello, World!", {
   *   x: 50,
   *   y: 700,
   *   size: 24,
   *   color: rgb(0, 0, 0),
   * });
   *
   * // With a different font
   * page.drawText("Bold Title", {
   *   x: 50,
   *   y: 650,
   *   font: StandardFonts.TimesBold,
   *   size: 18,
   * });
   *
   * // Multiline with wrapping
   * page.drawText(longText, {
   *   x: 50,
   *   y: 600,
   *   maxWidth: 500,
   *   lineHeight: 18,
   *   alignment: "justify",
   * });
   * ```
   */
  drawText(text: string, options: DrawTextOptions = {}): void {
    const x = options.x ?? 0;
    const y = options.y ?? 0;
    const font = options.font ?? "Helvetica";
    const fontSize = options.size ?? 12;
    const color = options.color ?? black;
    const lineHeight = options.lineHeight ?? fontSize * 1.2;
    const alignment = options.alignment ?? "left";

    // Register font and get its name
    const fontName = this.addFontResource(font);

    // Register graphics state for opacity if needed
    let gsName: string | undefined;

    if (options.opacity !== undefined && options.opacity < 1) {
      gsName = this.registerGraphicsState({ fillOpacity: options.opacity });
    }

    // Layout the text if multiline
    let lines: { text: string; width: number }[];

    if (options.maxWidth !== undefined) {
      const layout = layoutText(text, font, fontSize, options.maxWidth, lineHeight);
      lines = layout.lines;
    } else {
      // Split on explicit line breaks only
      lines = text.split(/\r\n|\r|\n/).map(line => ({
        text: line,
        width: measureText(line, font, fontSize),
      }));
    }

    // Build operators
    const ops: Operator[] = [pushGraphicsState()];

    if (gsName) {
      ops.push(setGraphicsState(`/${gsName}`));
    }

    // Apply rotation if specified
    if (options.rotate) {
      // Calculate text bounds for named origins using font metrics
      const textWidth = options.maxWidth ?? max(lines.map(l => l.width));

      // Get font metrics for accurate bounds
      let ascent: number;
      let descent: number;

      if (typeof font === "string") {
        // Standard 14 font - use built-in metrics
        const metrics = getStandard14BasicMetrics(font);
        ascent = metrics ? (metrics.ascent * fontSize) / 1000 : fontSize * 0.8;
        descent = metrics ? (Math.abs(metrics.descent) * fontSize) / 1000 : fontSize * 0.2;
      } else {
        // Embedded font - use font descriptor
        const desc = font.descriptor;
        ascent = desc ? (desc.ascent * fontSize) / 1000 : fontSize * 0.8;
        descent = desc ? (Math.abs(desc.descent) * fontSize) / 1000 : fontSize * 0.2;
      }

      // For multiline text, height is from top of first line to bottom of last line
      const firstLineTop = y + ascent;
      const lastLineBottom = y - (lines.length - 1) * lineHeight - descent;
      const textHeight = firstLineTop - lastLineBottom;

      // Bounds: x is left edge, y is bottom of text block
      const bounds = { x, y: lastLineBottom, width: textWidth, height: textHeight };
      const defaultOrigin = { x, y }; // baseline of first line
      const origin = resolveRotationOrigin(options.rotate.origin, bounds, defaultOrigin);

      const rad = (options.rotate.angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      ops.push(concatMatrix(1, 0, 0, 1, origin.x, origin.y));
      ops.push(concatMatrix(cos, sin, -sin, cos, 0, 0));
      ops.push(concatMatrix(1, 0, 0, 1, -origin.x, -origin.y));
    }

    // Set fill color for text
    ops.push(setFillColor(color));

    ops.push(beginText());
    ops.push(setFont(`/${fontName}`, fontSize));

    // Draw each line
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineY = y - i * lineHeight;

      if (line.text === "") {
        continue; // Skip empty lines (they still contribute to height)
      }

      // Calculate x position based on alignment
      let lineX = x;

      if (alignment === "center" && options.maxWidth !== undefined) {
        lineX = x + (options.maxWidth - line.width) / 2;
      } else if (alignment === "right" && options.maxWidth !== undefined) {
        lineX = x + options.maxWidth - line.width;
      }

      if (alignment === "justify" && options.maxWidth !== undefined && i < lines.length - 1) {
        // Justified text - draw each word separately
        const words = line.text.split(/\s+/).filter(w => w.length > 0);

        if (words.length > 1) {
          const positioned = layoutJustifiedLine(words, font, fontSize, options.maxWidth);

          for (const pw of positioned) {
            ops.push(setTextMatrix(1, 0, 0, 1, x + pw.x, lineY));
            ops.push(showText(this.encodeTextForFont(pw.word, font)));
          }

          continue;
        }
      }

      // Normal line drawing
      ops.push(setTextMatrix(1, 0, 0, 1, lineX, lineY));
      ops.push(showText(this.encodeTextForFont(line.text, font)));
    }

    ops.push(endText());
    ops.push(popGraphicsState());

    this.appendOperators(ops);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Image Drawing
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Draw an image on the page.
   *
   * If only width or height is specified, aspect ratio is preserved.
   * If neither is specified, image is drawn at natural size (in points).
   *
   * @example
   * ```typescript
   * const image = await pdf.embedImage(jpegBytes);
   *
   * // Draw at natural size
   * page.drawImage(image, { x: 50, y: 500 });
   *
   * // Scale to width, preserving aspect ratio
   * page.drawImage(image, { x: 50, y: 400, width: 200 });
   *
   * // With rotation
   * page.drawImage(image, {
   *   x: 300, y: 400,
   *   width: 100, height: 100,
   *   rotate: { angle: 45 },
   * });
   * ```
   */
  drawImage(image: PDFImage, options: DrawImageOptions = {}): void {
    const x = options.x ?? 0;
    const y = options.y ?? 0;

    const { width, height } = this.computeImageDimensions(image, options);

    // Add image XObject to resources
    const imageName = this.addXObjectResource(image.ref);

    // Build operators
    const ops: Operator[] = [pushGraphicsState()];

    // Apply opacity if needed
    if (options.opacity !== undefined && options.opacity < 1) {
      const gsName = this.registerGraphicsState({
        fillOpacity: options.opacity,
        strokeOpacity: options.opacity,
      });
      ops.push(setGraphicsState(`/${gsName}`));
    }

    // Apply rotation if specified
    if (options.rotate) {
      const bounds = { x, y, width, height };
      const defaultOrigin = { x: x + width / 2, y: y + height / 2 };
      const origin = resolveRotationOrigin(options.rotate.origin, bounds, defaultOrigin);

      const rad = (options.rotate.angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      ops.push(concatMatrix(1, 0, 0, 1, origin.x, origin.y));
      ops.push(concatMatrix(cos, sin, -sin, cos, 0, 0));
      ops.push(concatMatrix(1, 0, 0, 1, -origin.x, -origin.y));
    }

    // Apply transformation matrix to scale and position
    // Image XObjects are 1x1 unit, so we scale to desired size
    ops.push(concatMatrix(width, 0, 0, height, x, y));
    ops.push(operatorHelpers.paintXObject(imageName));
    ops.push(popGraphicsState());

    this.appendOperators(ops);
  }

  /**
   * Compute image dimensions based on options, preserving aspect ratio when appropriate.
   */
  private computeImageDimensions(
    image: PDFImage,
    options: DrawImageOptions,
  ): { width: number; height: number } {
    // Both specified - use as is (may distort)
    if (options.width !== undefined && options.height !== undefined) {
      return { width: options.width, height: options.height };
    }

    // Width specified - calculate height from aspect ratio
    if (options.width !== undefined) {
      return { width: options.width, height: options.width / image.aspectRatio };
    }

    // Height specified - calculate width from aspect ratio
    if (options.height !== undefined) {
      return { width: options.height * image.aspectRatio, height: options.height };
    }

    // Neither specified - use natural size in points
    return { width: image.widthInPoints, height: image.heightInPoints };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Path Drawing
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Start building a custom path.
   *
   * Returns a PathBuilder with a fluent API for constructing paths.
   * The path is drawn when you call stroke(), fill(), or fillAndStroke().
   *
   * @example
   * ```typescript
   * // Triangle with solid color
   * page.drawPath()
   *   .moveTo(100, 100)
   *   .lineTo(200, 100)
   *   .lineTo(150, 200)
   *   .close()
   *   .fill({ color: rgb(1, 0, 0) });
   *
   * // Complex shape with fill and stroke
   * page.drawPath()
   *   .moveTo(50, 50)
   *   .curveTo(100, 100, 150, 100, 200, 50)
   *   .lineTo(200, 150)
   *   .close()
   *   .fillAndStroke({
   *     color: rgb(0.9, 0.9, 1),
   *     borderColor: rgb(0, 0, 1),
   *   });
   *
   * // Circle with gradient fill (using shading pattern)
   * const gradient = pdf.createAxialShading({
   *   coords: [0, 0, 100, 0],
   *   stops: [{ offset: 0, color: rgb(1, 0, 0) }, { offset: 1, color: rgb(0, 0, 1) }],
   * });
   * const gradientPattern = pdf.createShadingPattern({ shading: gradient });
   * page.drawPath()
   *   .circle(200, 200, 50)
   *   .fill({ pattern: gradientPattern });
   *
   * // Rectangle with tiling pattern fill
   * const pattern = pdf.createTilingPattern({...});
   * page.drawPath()
   *   .rectangle(50, 300, 100, 100)
   *   .fill({ pattern });
   * ```
   */
  drawPath(): PathBuilder {
    return new PathBuilder(
      content => this.appendContent(content),
      options => {
        if (options.fillOpacity === undefined && options.strokeOpacity === undefined) {
          return null;
        }

        return this.registerGraphicsState(options);
      },
      shading => this.registerShading(shading),
      pattern => this.registerPattern(pattern),
    );
  }

  /**
   * Draw an SVG path on the page.
   *
   * This is a convenience method that parses an SVG path `d` attribute string
   * and draws it with the specified options. For more control, use `drawPath()`
   * with `appendSvgPath()`.
   *
   * By default, the path is filled with black. Specify `borderColor` without
   * `color` to stroke without filling.
   *
   * SVG paths are automatically transformed from SVG coordinate space (Y-down)
   * to PDF coordinate space (Y-up). Use `x`, `y` to position the path, and
   * `scale` to resize it.
   *
   * @param pathData - SVG path `d` attribute string
   * @param options - Drawing options (x, y, scale, color, etc.)
   *
   * @example
   * ```typescript
   * // Draw a Font Awesome heart icon at position (100, 500)
   * // Icon is 512x512 in SVG, scale to ~50pt
   * page.drawSvgPath(faHeartPath, {
   *   x: 100,
   *   y: 500,
   *   scale: 0.1,
   *   color: rgb(1, 0, 0),
   * });
   *
   * // Draw a simple triangle at default position (0, 0)
   * page.drawSvgPath("M 0 0 L 50 0 L 25 40 Z", {
   *   color: rgb(0, 0, 1),
   * });
   *
   * // Stroke a curve
   * page.drawSvgPath("M 0 0 C 10 10, 30 10, 40 0", {
   *   x: 200,
   *   y: 300,
   *   borderColor: rgb(0, 0, 0),
   *   borderWidth: 2,
   * });
   * ```
   */
  drawSvgPath(pathData: string, options: DrawSvgPathOptions = {}): void {
    const builder = this.drawPath();
    builder.appendSvgPath(pathData, {
      flipY: options.flipY ?? true,
      scale: options.scale ?? 1,
      translateX: options.x ?? 0,
      translateY: options.y ?? 0,
    });

    const hasFill = options.color !== undefined || options.pattern !== undefined;
    const hasStroke = options.borderColor !== undefined || options.borderPattern !== undefined;

    if (hasFill && hasStroke) {
      builder.fillAndStroke(options);

      return;
    }

    if (hasStroke) {
      builder.stroke(options);

      return;
    }

    // Default: fill with black if no color specified and no pattern
    builder.fill(hasFill ? options : { ...options, color: black });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Low-Level Drawing API
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Emit raw PDF operators to the page content stream.
   *
   * This is the low-level drawing API that gives you direct control over
   * PDF content stream operators. Use this when you need advanced features
   * like matrix transforms, graphics state stack, gradients, or patterns
   * that aren't available through the high-level drawing methods.
   *
   * **Important**: The caller is responsible for valid operator sequences.
   * Invalid sequences may produce corrupted PDFs that won't render correctly.
   *
   * @param operators - Array of operators to emit
   *
   * @example
   * ```typescript
   * import { PDF, ops } from "@cloudraker/libpdf";
   *
   * const pdf = await PDF.create();
   * const page = pdf.addPage();
   *
   * page.drawOperators([
   *   ops.pushGraphicsState(),
   *   ops.concatMatrix(1, 0, 0, 1, 100, 200),  // translate
   *   ops.setNonStrokingRGB(1, 0, 0),
   *   ops.rectangle(0, 0, 50, 50),
   *   ops.fill(),
   *   ops.popGraphicsState(),
   * ]);
   * ```
   */
  drawOperators(operators: Operator[]): void {
    this.appendOperators(operators);
  }

  /**
   * Register a font resource and return its operator name.
   *
   * The same font registered multiple times returns the same name (deduplication).
   *
   * @param font - Font to register (EmbeddedFont or Standard 14 font name)
   * @returns The resource name for use with operators (e.g., "F0")
   *
   * @example
   * ```typescript
   * const font = await pdf.embedFont(fontBytes);
   * const fontName = page.registerFont(font);
   *
   * page.drawOperators([
   *   ops.beginText(),
   *   ops.setFont(fontName, 12),
   *   ops.showText("Hello"),
   *   ops.endText(),
   * ]);
   * ```
   */
  registerFont(font: FontInput): string {
    if (typeof font === "string") {
      // Standard 14 font - inline dicts, not references
      return this.addFontResource(font);
    }

    // Embedded font - get reference
    const fontRef = this.ctx.getFontRef(font);

    if (!fontRef) {
      throw new Error("Font must be prepared before registering");
    }

    return this.registerResource(fontRef, "Font", "F");
  }

  /**
   * Register an image resource and return its operator name.
   *
   * The same image registered multiple times returns the same name (deduplication).
   *
   * @param image - The PDFImage to register
   * @returns The resource name for use with paintXObject operator (e.g., "Im0")
   *
   * @example
   * ```typescript
   * const image = await pdf.embedImage(imageBytes);
   * const imageName = page.registerImage(image);
   *
   * page.drawOperators([
   *   ops.pushGraphicsState(),
   *   ops.concatMatrix(100, 0, 0, 100, 200, 500),
   *   ops.paintXObject(imageName),
   *   ops.popGraphicsState(),
   * ]);
   * ```
   */
  registerImage(image: PDFImage): string {
    return this.registerResource(image.ref, "XObject", "Im");
  }

  /**
   * Register a shading (gradient) resource and return its operator name.
   *
   * The same shading registered multiple times returns the same name (deduplication).
   *
   * @param shading - The PDFShading to register
   * @returns The resource name for use with paintShading operator (e.g., "Sh0")
   *
   * @example
   * ```typescript
   * const gradient = pdf.createAxialShading({
   *   coords: [0, 0, 100, 0],
   *   stops: [{ offset: 0, color: rgb(1, 0, 0) }, { offset: 1, color: rgb(0, 0, 1) }],
   * });
   * const shadingName = page.registerShading(gradient);
   *
   * page.drawOperators([
   *   ops.pushGraphicsState(),
   *   ops.rectangle(50, 50, 100, 100),
   *   ops.clip(),
   *   ops.endPath(),
   *   ops.paintShading(shadingName),
   *   ops.popGraphicsState(),
   * ]);
   * ```
   */
  registerShading(shading: PDFShading): string {
    return this.registerResource(shading.ref, "Shading", "Sh");
  }

  /**
   * Register a pattern resource and return its operator name.
   *
   * The same pattern registered multiple times returns the same name (deduplication).
   *
   * @param pattern - The PDFPattern to register
   * @returns The resource name for use with setNonStrokingColorN operator (e.g., "P0")
   *
   * @example
   * ```typescript
   * // Create a checkerboard pattern
   * const pattern = pdf.createTilingPattern({
   *   bbox: { x: 0, y: 0, width: 10, height: 10 },
   *   xStep: 10,
   *   yStep: 10,
   *   operators: [
   *     ops.setNonStrokingGray(0.8),
   *     ops.rectangle(0, 0, 5, 5),
   *     ops.fill(),
   *   ],
   * });
   * const patternName = page.registerPattern(pattern);
   *
   * // Fill a rectangle with the pattern
   * page.drawOperators([
   *   ops.setNonStrokingColorSpace(ColorSpace.Pattern),
   *   ops.setNonStrokingColorN(patternName),
   *   ops.rectangle(100, 100, 200, 200),
   *   ops.fill(),
   * ]);
   * ```
   */
  registerPattern(pattern: PDFPattern): string {
    return this.registerResource(pattern.ref, "Pattern", "P");
  }

  /**
   * Register an extended graphics state resource and return its operator name.
   *
   * The same ExtGState registered multiple times returns the same name (deduplication).
   *
   * @param state - The PDFExtGState to register
   * @returns The resource name for use with setGraphicsState operator (e.g., "GS0")
   *
   * @example
   * ```typescript
   * const gs = pdf.createExtGState({
   *   fillOpacity: 0.5,
   *   strokeOpacity: 0.8,
   *   blendMode: "Multiply",
   * });
   * const gsName = page.registerExtGState(gs);
   *
   * page.drawOperators([
   *   ops.pushGraphicsState(),
   *   ops.setGraphicsState(gsName),
   *   ops.setNonStrokingRGB(1, 0, 0),
   *   ops.rectangle(100, 100, 50, 50),
   *   ops.fill(),
   *   ops.popGraphicsState(),
   * ]);
   * ```
   */
  registerExtGState(state: PDFExtGState): string {
    return this.registerResource(state.ref, "ExtGState", "GS");
  }

  /**
   * Register a Form XObject resource and return its operator name.
   *
   * The same XObject registered multiple times returns the same name (deduplication).
   *
   * @param xobject - The PDFFormXObject or PDFEmbeddedPage to register
   * @returns The resource name for use with paintXObject operator (e.g., "Fm0")
   *
   * @example
   * ```typescript
   * // Create a reusable stamp
   * const stamp = pdf.createFormXObject({
   *   bbox: { x: 0, y: 0, width: 100, height: 50 },
   *   operators: [
   *     ops.setNonStrokingRGB(1, 0, 0),
   *     ops.rectangle(0, 0, 100, 50),
   *     ops.fill(),
   *     ops.beginText(),
   *     ops.setFont(fontName, 12),
   *     ops.setNonStrokingGray(1),
   *     ops.moveText(10, 18),
   *     ops.showText("STAMP"),
   *     ops.endText(),
   *   ],
   * });
   * const xobjectName = page.registerXObject(stamp);
   *
   * // Use the stamp at different positions
   * page.drawOperators([
   *   ops.pushGraphicsState(),
   *   ops.concatMatrix(1, 0, 0, 1, 200, 700),
   *   ops.paintXObject(xobjectName),
   *   ops.popGraphicsState(),
   * ]);
   * ```
   */
  registerXObject(xobject: PDFFormXObject | PDFEmbeddedPage): string {
    return this.registerResource(xobject.ref, "XObject", "Fm");
  }

  /**
   * Add an XObject reference to the page's resources.
   * Returns the name assigned to the XObject.
   */
  private addXObjectResource(ref: PdfRef): PdfName {
    return addResource({
      resources: this.getResources(),
      category: "XObject",
      ref,
      prefix: "Fm",
      resolve: this.ctx.resolve.bind(this.ctx),
    });
  }

  /**
   * Register a resource reference in a resource subdictionary.
   *
   * Handles deduplication via cache and existing entry scanning.
   *
   * @param ref - The object reference to register
   * @param resourceType - The resource subdictionary key (e.g., "Font", "XObject")
   * @param prefix - The name prefix (e.g., "F", "Im", "Sh")
   * @returns The resource name for use in operators
   */
  private registerResource(ref: PdfRef, resourceType: ResourceCategory, prefix: string): string {
    // Check cache for deduplication
    const cachedName = this._resourceCache.get(ref);

    if (cachedName) {
      return cachedName;
    }

    const name = addResource({
      resources: this.getResources(),
      category: resourceType,
      ref,
      prefix,
      resolve: this.ctx.resolve.bind(this.ctx),
      textOnly: true,
    }).value;

    this._resourceCache.set(ref, name);

    return name;
  }

  /**
   * Create and register a graphics state, returning its resource name.
   *
   * This is an internal helper for high-level drawing methods.
   * For the public low-level API, use `pdf.createExtGState()` + `page.registerExtGState()`.
   */
  private registerGraphicsState(options: { fillOpacity?: number; strokeOpacity?: number }): string {
    const dict = PDFExtGState.createDict(options);
    const ref = this.ctx.register(dict);

    return this.registerExtGState({ type: "extgstate", ref });
  }

  /**
   * Append operators to the page content stream (foreground).
   */
  private appendOperators(ops: Operator[]): void {
    this.appendContent(serializeOperators(ops));
  }

  /**
   * Prepend operators to the page content stream (background).
   */
  private prependOperators(ops: Operator[]): void {
    this.prependContent(serializeOperators(ops));
  }

  /**
   * Add a font resource to the page and return its name.
   */
  private addFontResource(font: FontInput): string {
    const resources = this.getResources();

    let fonts = resources.get("Font", this.ctx.resolve.bind(this.ctx));

    if (!(fonts instanceof PdfDict)) {
      fonts = new PdfDict();
      resources.set("Font", fonts);
    }

    if (typeof font === "string") {
      // Standard 14 font - create inline font dict
      if (!isStandard14Font(font)) {
        throw new Error(`Unknown Standard 14 font: ${font}`);
      }

      // Check if we already have this font
      for (const [existingName, value] of fonts) {
        if (value instanceof PdfDict) {
          const baseFont = value.get("BaseFont", this.ctx.resolve.bind(this.ctx));

          if (existingName.isText && baseFont instanceof PdfName && baseFont.value === font) {
            return existingName.value;
          }
        }
      }

      // Create new font dict
      // Add /Encoding WinAnsiEncoding for non-Symbol/ZapfDingbats fonts.
      // Symbol and ZapfDingbats use their built-in encoding (no /Encoding entry).
      const fontDict = isWinAnsiStandard14(font)
        ? PdfDict.of({
            Type: PdfName.of("Font"),
            Subtype: PdfName.of("Type1"),
            BaseFont: PdfName.of(font),
            Encoding: PdfName.of("WinAnsiEncoding"),
          })
        : PdfDict.of({
            Type: PdfName.of("Font"),
            Subtype: PdfName.of("Type1"),
            BaseFont: PdfName.of(font),
          });

      const fontName = uniqueResourceName(fonts, "F");
      fonts.set(fontName, fontDict);

      return fontName;
    }

    // Embedded font - get reference from PDFFonts
    if (font instanceof EmbeddedFont) {
      const fontRef = this.ctx.getFontRef(font);

      // Check if we already have this font reference
      for (const [existingName, value] of fonts) {
        if (
          existingName.isText &&
          value instanceof PdfRef &&
          value.objectNumber === fontRef.objectNumber &&
          value.generation === fontRef.generation
        ) {
          return existingName.value;
        }
      }

      // Add font reference to page resources
      const fontName = uniqueResourceName(fonts, "F");
      fonts.set(fontName, fontRef);

      return fontName;
    }

    throw new Error("Unknown font type");
  }

  /**
   * Encode text to a PDF string for the given font.
   *
   * Standard 14 fonts use WinAnsiEncoding (or SymbolEncoding/ZapfDingbatsEncoding).
   * Unencodable characters are substituted with .notdef (byte 0x00).
   * Embedded fonts use Identity-H encoding with glyph IDs.
   */
  private encodeTextForFont(text: string, font: FontInput): PdfString {
    if (typeof font === "string") {
      // Standard 14 font - use the appropriate encoding
      const encoding = getEncodingForStandard14(font);
      const codes: number[] = [];

      for (const char of text) {
        if (encoding.canEncode(char)) {
          // biome-ignore lint/style/noNonNullAssertion: canEncode guarantees getCode succeeds
          codes.push(encoding.getCode(char.codePointAt(0)!)!);
        } else {
          // Substitute unencodable characters with .notdef (byte 0x00)
          codes.push(0x00);
        }
      }

      const bytes = new Uint8Array(codes);

      // Use hex format for defense-in-depth: hex strings are pure ASCII
      // and immune to any string encoding transformation
      return PdfString.fromBytes(bytes);
    }

    // Embedded font - use Identity-H encoding with GIDs
    // With CIDToGIDMap /Identity, the content stream must contain glyph IDs
    const gids = font.encodeTextToGids(text);
    const bytes = new Uint8Array(gids.length * 2);

    for (let i = 0; i < gids.length; i++) {
      const gid = gids[i];
      bytes[i * 2] = (gid >> 8) & 0xff;
      bytes[i * 2 + 1] = gid & 0xff;
    }

    return PdfString.fromBytes(bytes);
  }
}

const NEWLINE = new Uint8Array([0x0a]);

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? new TextEncoder().encode(content) : content;
}

/**
 * The surface of `SignatureAppearance.draw`: a form XObject the size of the
 * widget rectangle, with its origin at the lower-left corner. It becomes the
 * normal appearance (/AP /N) of the widget.
 */
export class AppearanceSurface extends DrawingSurface {
  readonly width: number;
  readonly height: number;

  private readonly resources = new PdfDict();
  private readonly chunks: Uint8Array[] = [];

  /** @internal Created by the signing API. */
  constructor(ctx: PDFContext, width: number, height: number) {
    super(ctx);
    this.width = width;
    this.height = height;
  }

  getResources(): PdfDict {
    return this.resources;
  }

  protected appendContent(content: string | Uint8Array): void {
    this.chunks.push(toBytes(content));
  }

  protected prependContent(content: string | Uint8Array): void {
    this.chunks.unshift(toBytes(content));
  }

  /** @internal Registers the form XObject and returns its reference. */
  toFormXObject(): PdfRef {
    const content = concatBytes(
      this.chunks.flatMap((chunk, i) => (i ? [NEWLINE, chunk] : [chunk])),
    );
    const stream = PDFFormXObject.createStream(
      { bbox: { x: 0, y: 0, width: this.width, height: this.height }, operators: [] },
      content,
    );

    stream.set("Resources", this.resources);

    return this.ctx.register(stream);
  }
}
