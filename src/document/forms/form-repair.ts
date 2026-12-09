/**
 * Explicit AcroForm repair for forms whose field tree misses widgets the pages render.
 *
 * Per PDF 32000-1 §12.7.3 a field exists only if /AcroForm /Fields reaches it.
 * Some generators list widgets only in a page's /Annots, and keep a stale
 * off-page copy of one of them in /Fields. Viewers fill such forms anyway,
 * while a spec-faithful tree walk sees almost nothing.
 *
 * Never run implicitly: loading and saving must leave a document as it was.
 */

import type { ObjectRegistry } from "#src/document/object-registry";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfRef } from "#src/objects/pdf-ref";

/**
 * What {@link repairAcroForm} changed. All zero for a conformant form.
 */
export interface FormRepairResult {
  /** Fields added to /AcroForm /Fields because no root or /Kids reached them. */
  attached: number;
  /** Widget annotations given the /P page back-reference they lacked. */
  stamped: number;
  /** /Fields entries removed: widgets no page renders, without /Kids. */
  pruned: number;
}

interface RenderedWidget {
  ref: PdfRef;
  dict: PdfDict;
}

/**
 * Repair the form field tree in place. Idempotent.
 *
 * @param catalog The document catalog
 * @param registry The object registry
 * @param pageRefs Page references in document order
 */
export function repairAcroForm(
  catalog: PdfDict,
  registry: ObjectRegistry,
  pageRefs: PdfRef[],
): FormRepairResult {
  const resolve = registry.resolve.bind(registry);
  const acroForm = catalog.getDict("AcroForm", resolve);

  // Without a form there is no /DR or /DA to give the widgets; inventing one is not a repair.
  if (!acroForm) {
    return { attached: 0, stamped: 0, pruned: 0 };
  }

  const { widgets, stamped } = indexRenderedWidgets(pageRefs, registry);
  const rendered = new Set(widgets.map(w => w.ref));

  let fields = acroForm.getArray("Fields", resolve);
  const pruned = fields ? pruneDeadWidgets(fields, rendered, registry) : 0;
  const known = fields ? reachableFromFields(fields, registry) : new Set<PdfRef>();

  let attached = 0;

  for (const widget of widgets) {
    const root = findUnreachedRoot(widget, known, registry);

    if (!root) {
      continue;
    }

    if (!fields) {
      fields = new PdfArray([]);
      acroForm.set("Fields", fields);
    }

    fields.push(root);
    known.add(root);
    attached++;
  }

  return { attached, stamped, pruned };
}

function indexRenderedWidgets(
  pageRefs: PdfRef[],
  registry: ObjectRegistry,
): { widgets: RenderedWidget[]; stamped: number } {
  const resolve = registry.resolve.bind(registry);
  const widgets: RenderedWidget[] = [];
  const seen = new Set<PdfRef>();
  let stamped = 0;

  for (const pageRef of pageRefs) {
    const page = resolve(pageRef);

    if (!(page instanceof PdfDict)) {
      continue;
    }

    const annots = page.getArray("Annots", resolve);

    for (const item of annots ?? []) {
      // A direct annotation dict has no reference /Fields could hold.
      if (!(item instanceof PdfRef) || seen.has(item)) {
        continue;
      }

      const annot = resolve(item);

      if (!(annot instanceof PdfDict) || annot.getName("Subtype", resolve)?.value !== "Widget") {
        continue;
      }

      seen.add(item);

      if (!annot.has("P")) {
        annot.set("P", pageRef);
        stamped++;
      }

      widgets.push({ ref: item, dict: annot });
    }
  }

  return { widgets, stamped };
}

/**
 * Drop /Fields roots that are bare widgets no page renders. Such a root is
 * typically a stale copy of a rendered widget and collides with it by name.
 */
function pruneDeadWidgets(
  fields: PdfArray,
  rendered: Set<PdfRef>,
  registry: ObjectRegistry,
): number {
  const resolve = registry.resolve.bind(registry);
  let pruned = 0;

  for (let i = fields.length - 1; i >= 0; i--) {
    const item = fields.at(i);

    if (!(item instanceof PdfRef) || rendered.has(item)) {
      continue;
    }

    const dict = resolve(item);

    if (
      dict instanceof PdfDict &&
      dict.getName("Subtype", resolve)?.value === "Widget" &&
      !dict.has("Kids")
    ) {
      fields.remove(i);
      pruned++;
    }
  }

  return pruned;
}

function reachableFromFields(fields: PdfArray, registry: ObjectRegistry): Set<PdfRef> {
  const resolve = registry.resolve.bind(registry);
  const known = new Set<PdfRef>();
  const queue = fields.toArray();

  while (queue.length > 0) {
    const item = queue.pop();

    if (!(item instanceof PdfRef) || known.has(item)) {
      continue;
    }

    known.add(item);

    const dict = resolve(item);

    if (dict instanceof PdfDict) {
      queue.push(...(dict.getArray("Kids", resolve) ?? []));
    }
  }

  return known;
}

/**
 * Walk up /Parent to the field that should be a /Fields root. Returns null
 * when /Fields already reaches the widget or any of its ancestors, so a
 * partially listed hierarchy is not attached twice.
 */
function findUnreachedRoot(
  widget: RenderedWidget,
  known: Set<PdfRef>,
  registry: ObjectRegistry,
): PdfRef | null {
  const chain = new Set<PdfRef>([widget.ref]);
  let ref = widget.ref;
  let dict = widget.dict;

  if (known.has(ref)) {
    return null;
  }

  for (;;) {
    const parentRef = dict.getRef("Parent");

    if (!parentRef || chain.has(parentRef)) {
      return ref;
    }

    if (known.has(parentRef)) {
      return null;
    }

    const parent = registry.resolve(parentRef);

    if (!(parent instanceof PdfDict)) {
      return ref;
    }

    chain.add(parentRef);
    ref = parentRef;
    dict = parent;
  }
}
