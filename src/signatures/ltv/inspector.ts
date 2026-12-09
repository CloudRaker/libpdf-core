/**
 * Read-only inspection of a document's long-term validation data.
 */

import type { PDF } from "#src/api/pdf";

import { getArchivalTimestampExpiry } from "./archival-expiry";

/**
 * Reads the long-term validation state of a loaded document. Never modifies it.
 *
 * @example
 * ```typescript
 * const expiry = new LtvInspector(pdf).archivalTimestampExpiry();
 *
 * if (expiry && expiry.getTime() - margin < Date.now()) {
 *   await pdf.addArchivalData({ timestampAuthority: tsa });
 * }
 * ```
 */
export class LtvInspector {
  constructor(private readonly pdf: PDF) {}

  /**
   * The date the newest archival document timestamp stops being verifiable.
   *
   * The earliest `notAfter` in the certificate chain of the newest document
   * timestamp (the last `/Type /DocTimeStamp` in `/AcroForm /Fields`). The
   * chain is the certificates in the timestamp token plus their issuers found
   * in the token and in the `/DSS /Certs`, up to a self-signed root. A PAdES
   * B-LTA document needs a new document timestamp before this date; subtract
   * your own safety margin. When an issuer is in neither the token nor the DSS,
   * the walk stops there, so the date covers only the certificates found.
   *
   * @returns The earliest expiry, or null when the document has no document
   *          timestamp or its token cannot be read
   */
  archivalTimestampExpiry(): Date | null {
    return getArchivalTimestampExpiry(this.pdf.getCatalog(), ref => this.pdf.context.resolve(ref));
  }
}
