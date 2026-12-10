/**
 * Read-only inspection of a document's long-term validation data.
 *
 * A PAdES B-LTA document ends with a document timestamp. A validator can check
 * it only while every certificate in its chain is valid, so a new document
 * timestamp must be added before the first of them expires.
 *
 * ETSI EN 319 142-1: PAdES digital signatures (B-LTA)
 */

import type { PDF } from "#src/api/pdf";
import { bytesToHex } from "#src/helpers/buffer";
import { PdfStream } from "#src/objects/pdf-stream";
import { PdfString } from "#src/objects/pdf-string";
import { parseCertificate } from "#src/signatures/formats/common";
import { extractTimestampCertificates, stripDerPadding } from "#src/signatures/utils";
import type * as pkijs from "pkijs";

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
   * timestamp (the last `/Type /DocTimeStamp` signature field). The chain is
   * the certificates in the timestamp token plus their issuers found in the
   * token and in the `/DSS /Certs`, walked by issuer name up to a self-signed
   * root. A PAdES B-LTA document needs a new document timestamp before this
   * date; subtract your own safety margin. When an issuer is in neither the
   * token nor the DSS, the walk stops there, so the date covers only the
   * certificates found.
   *
   * @returns The earliest expiry, or null when the document has no document
   *          timestamp or its token cannot be read
   */
  archivalTimestampExpiry(): Date | null {
    const token = this.newestDocumentTimestamp();

    if (!token) {
      return null;
    }

    let tokenCerts: pkijs.Certificate[];

    try {
      tokenCerts = extractTimestampCertificates(stripDerPadding(token)).map(parseCertificate);
    } catch {
      return null;
    }

    if (tokenCerts.length === 0) {
      return null;
    }

    const pool = [...tokenCerts, ...this.dssCertificates()];
    const chain = new Map<string, pkijs.Certificate>();
    const queue = [...tokenCerts];

    // The queue grows while it is walked: each certificate adds its issuers.
    for (const cert of queue) {
      const key = bytesToHex(new Uint8Array(cert.toSchema().toBER(false)));

      if (chain.has(key)) {
        continue;
      }

      chain.set(key, cert);

      // A cross-signed root has two issuers with the same name: both count.
      if (!cert.issuer.isEqual(cert.subject)) {
        queue.push(...pool.filter(candidate => candidate.subject.isEqual(cert.issuer)));
      }
    }

    return new Date(Math.min(...[...chain.values()].map(cert => cert.notAfter.value.getTime())));
  }

  /** The /Contents bytes of the last /DocTimeStamp signature field. */
  private newestDocumentTimestamp(): Uint8Array | null {
    let newest: Uint8Array | null = null;

    for (const field of this.pdf.getForm()?.getSignatureFields() ?? []) {
      const dict = field.getSignatureDict();
      const contents = dict?.get("Contents");

      if (dict?.getName("Type")?.value === "DocTimeStamp" && contents instanceof PdfString) {
        newest = contents.bytes;
      }
    }

    return newest;
  }

  /** Every readable certificate in the catalog /DSS /Certs array. */
  private dssCertificates(): pkijs.Certificate[] {
    const resolve = this.pdf.context.resolve.bind(this.pdf.context);
    const certs = this.pdf.getCatalog().getDict("DSS", resolve)?.getArray("Certs", resolve);
    const result: pkijs.Certificate[] = [];

    for (let i = 0; i < (certs?.length ?? 0); i++) {
      const stream = certs?.at(i, resolve);

      if (!(stream instanceof PdfStream)) {
        continue;
      }

      try {
        result.push(parseCertificate(stream.getDecodedData()));
      } catch {
        // An unreadable entry cannot extend the chain.
      }
    }

    return result;
  }
}
