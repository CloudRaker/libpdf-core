/**
 * RFC 3161 Timestamp Authority client.
 *
 * Provides timestamp tokens that prove a document existed at a specific point
 * in time. Used for PAdES B-T level and above.
 *
 * RFC 3161: Internet X.509 Public Key Infrastructure Time-Stamp Protocol (TSP)
 */

import { bytesToHex, toArrayBuffer } from "#src/helpers/buffer.ts";
import {
  Boolean as AsnBoolean,
  fromBER,
  Integer,
  ObjectIdentifier,
  OctetString,
  Sequence,
} from "asn1js";
import * as pkijs from "pkijs";

import { getCrypto } from "./crypto/crypto-engine";
import {
  OID_DATA,
  OID_MESSAGE_DIGEST,
  OID_ML_DSA_44,
  OID_ML_DSA_65,
  OID_ML_DSA_87,
  OID_SHA256,
  OID_SHA384,
  OID_SHA512,
  OID_TST_INFO,
} from "./oids";
import type { DigestAlgorithm, TimestampAuthority } from "./types";
import { TimestampError } from "./types";
import { hashData } from "./utils";

/**
 * Get the OID for a digest algorithm.
 */
function getDigestAlgorithmOid(algorithm: DigestAlgorithm): string {
  switch (algorithm) {
    case "SHA-256":
      return OID_SHA256;
    case "SHA-384":
      return OID_SHA384;
    case "SHA-512":
      return OID_SHA512;
  }
}

const DIGEST_ALGORITHMS: Record<string, DigestAlgorithm> = {
  [OID_SHA256]: "SHA-256",
  [OID_SHA384]: "SHA-384",
  [OID_SHA512]: "SHA-512",
};

type MlDsaParameterSet = "ml_dsa44" | "ml_dsa65" | "ml_dsa87";

const ML_DSA_PARAMETER_SETS: Record<string, MlDsaParameterSet | undefined> = {
  [OID_ML_DSA_44]: "ml_dsa44",
  [OID_ML_DSA_65]: "ml_dsa65",
  [OID_ML_DSA_87]: "ml_dsa87",
};

/**
 * Verify an ML-DSA SignerInfo over `tstInfo` (RFC 9882), which pkijs cannot do.
 * The noble implementation is loaded only when such a token shows up.
 */
async function verifyMlDsa(
  signedData: pkijs.SignedData,
  tstInfo: ArrayBuffer,
  parameterSet: MlDsaParameterSet,
): Promise<boolean> {
  const signerInfo = signedData.signerInfos[0];
  const { sid, signedAttrs } = signerInfo;
  const certificate = signedData.certificates?.find(
    (c): c is pkijs.Certificate =>
      c instanceof pkijs.Certificate &&
      sid instanceof pkijs.IssuerAndSerialNumber &&
      c.issuer.isEqual(sid.issuer) &&
      c.serialNumber.isEqual(sid.serialNumber),
  );

  if (!certificate) {
    throw new Error("its signing certificate is not in the token");
  }

  const digestAlgorithm = DIGEST_ALGORITHMS[signerInfo.digestAlgorithm.algorithmId];

  if (!signedAttrs || !digestAlgorithm) {
    throw new Error("no signed attributes with a supported digest");
  }

  const spki = certificate.subjectPublicKeyInfo;
  const messageDigest = signedAttrs.attributes.find(a => a.type === OID_MESSAGE_DIGEST)?.values[0];

  if (
    spki.algorithm.algorithmId !== signerInfo.signatureAlgorithm.algorithmId ||
    !(messageDigest instanceof OctetString) ||
    bytesToHex(messageDigest.valueBlock.valueHexView) !==
      bytesToHex(await hashData(new Uint8Array(tstInfo), digestAlgorithm))
  ) {
    return false;
  }

  // The signature covers the signed attributes as a DER SET, not with their [0] IMPLICIT tag.
  const toBeSigned = new Uint8Array(signedAttrs.encodedValue).slice();

  toBeSigned[0] = 0x31;

  const mlDsa = (await import("@noble/post-quantum/ml-dsa.js"))[parameterSet];

  return mlDsa.verify(
    signerInfo.signature.valueBlock.valueHexView,
    toBeSigned,
    spki.subjectPublicKey.valueBlock.valueHexView,
  );
}

/**
 * Check that a timestamp token answers the request that was sent.
 *
 * The token must be a CMS SignedData holding a TSTInfo, its message imprint
 * must equal `digest` under `algorithm`, and its signature must verify with a
 * certificate embedded in the token (RFC 3161, section 2.4.2). The certificate
 * chain is not checked: this catches a wrong or damaged token, it does not
 * decide whether the TSA is trusted. ML-DSA signatures are verified too; a
 * signature algorithm that cannot be verified fails the check.
 *
 * @throws {TimestampError} if the token fails any of these checks
 */
export async function assertWellFormedTimestampToken(
  token: Uint8Array,
  digest: Uint8Array,
  algorithm: DigestAlgorithm,
): Promise<void> {
  let imprint: pkijs.MessageImprint;
  let verified: boolean;

  try {
    const contentInfo = pkijs.ContentInfo.fromBER(toArrayBuffer(token));
    const signedData = new pkijs.SignedData({ schema: contentInfo.content });
    const { eContentType, eContent } = signedData.encapContentInfo;

    if (eContentType !== OID_TST_INFO || !eContent) {
      throw new Error("no TSTInfo content");
    }

    const tstInfo = eContent.getValue();

    imprint = pkijs.TSTInfo.fromBER(tstInfo).messageImprint;

    const signatureOid = signedData.signerInfos[0]?.signatureAlgorithm.algorithmId ?? "";
    const mlDsa = ML_DSA_PARAMETER_SETS[signatureOid];

    if (mlDsa) {
      verified = await verifyMlDsa(signedData, tstInfo, mlDsa);
    } else {
      // pkijs checks a TSTInfo payload against the timestamped data itself,
      // which is not at hand here (only its digest is). Verify the signature
      // over the TSTInfo as detached content; the imprint is compared below.
      // pkijs throws on an algorithm it does not know.
      signedData.encapContentInfo = new pkijs.EncapsulatedContentInfo({ eContentType: OID_DATA });
      verified = await signedData.verify(
        { signer: 0, data: tstInfo, checkChain: false },
        getCrypto(),
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    throw new TimestampError(`Invalid timestamp token: ${message}`);
  }

  if (!verified) {
    throw new TimestampError("Invalid timestamp token: its signature does not verify");
  }

  if (
    imprint.hashAlgorithm.algorithmId !== getDigestAlgorithmOid(algorithm) ||
    bytesToHex(new Uint8Array(imprint.hashedMessage.getValue())) !== bytesToHex(digest)
  ) {
    throw new TimestampError("Timestamp token does not cover the digest that was sent");
  }
}

/**
 * Options for HttpTimestampAuthority.
 */
export interface HttpTimestampAuthorityOptions {
  /**
   * Custom HTTP headers to send with requests.
   * Use for authentication (e.g., "Authorization": "Bearer token").
   */
  headers?: Record<string, string>;

  /**
   * Request timeout in milliseconds.
   * @default 30000
   */
  timeout?: number;

  /**
   * Custom fetch implementation for advanced auth/middleware.
   */
  fetch?: typeof globalThis.fetch;
}

/**
 * HTTP-based RFC 3161 Timestamp Authority client.
 *
 * Sends timestamp requests to a TSA server and returns the timestamp token.
 *
 * @example
 * ```typescript
 * const tsa = new HttpTimestampAuthority("http://timestamp.digicert.com");
 * const token = await tsa.timestamp(signatureDigest, "SHA-256");
 * ```
 *
 * @example
 * ```typescript
 * // With authentication
 * const tsa = new HttpTimestampAuthority("https://tsa.example.com", {
 *   headers: { "Authorization": "Bearer token123" },
 *   timeout: 60000,
 * });
 * ```
 */
export class HttpTimestampAuthority implements TimestampAuthority {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly timeout: number;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(url: string, options: HttpTimestampAuthorityOptions = {}) {
    this.url = url;
    this.headers = options.headers ?? {};
    this.timeout = options.timeout ?? 30000;
    // workerd throws "Illegal invocation" when fetch runs with a `this` other than the global.
    this.fetchFn = (options.fetch ?? globalThis.fetch).bind(globalThis);
  }

  /**
   * Request a timestamp token for the given digest.
   *
   * @param digest - The hash to timestamp (typically the signature value)
   * @param algorithm - The digest algorithm used
   * @returns DER-encoded TimeStampToken
   * @throws {TimestampError} if the request fails or the response is invalid
   */
  async timestamp(digest: Uint8Array, algorithm: DigestAlgorithm): Promise<Uint8Array> {
    // Build the timestamp request
    const request = this.buildTimestampRequest(digest, algorithm);

    try {
      // Send request with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      const response = await this.fetchFn(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/timestamp-query",
          Accept: "application/timestamp-reply",
          ...this.headers,
        },
        body: request,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new TimestampError(
          `TSA request failed: HTTP ${response.status} ${response.statusText}`,
        );
      }

      const responseData = await response.arrayBuffer();
      return this.parseTimestampResponse(new Uint8Array(responseData));
    } catch (error) {
      if (error instanceof TimestampError) {
        throw error;
      }

      if (error instanceof Error && error.name === "AbortError") {
        throw new TimestampError(`TSA request timed out after ${this.timeout}ms`);
      }

      const message = error instanceof Error ? error.message : String(error);
      throw new TimestampError(`TSA request failed: ${message}`);
    }
  }

  /**
   * Build an RFC 3161 TimeStampReq.
   *
   * TimeStampReq ::= SEQUENCE {
   *   version         INTEGER { v1(1) },
   *   messageImprint  MessageImprint,
   *   reqPolicy       TSAPolicyId OPTIONAL,
   *   nonce           INTEGER OPTIONAL,
   *   certReq         BOOLEAN DEFAULT FALSE,
   *   extensions      [0] IMPLICIT Extensions OPTIONAL
   * }
   *
   * MessageImprint ::= SEQUENCE {
   *   hashAlgorithm   AlgorithmIdentifier,
   *   hashedMessage   OCTET STRING
   * }
   */
  private buildTimestampRequest(digest: Uint8Array, algorithm: DigestAlgorithm): Uint8Array {
    // Generate a random nonce for replay protection
    const nonce = new Uint8Array(8);
    crypto.getRandomValues(nonce);

    const nonceValue = BigInt(`0x${bytesToHex(nonce)}`);

    // Build MessageImprint
    const messageImprint = new Sequence({
      value: [
        // AlgorithmIdentifier
        new Sequence({
          value: [
            new ObjectIdentifier({ value: getDigestAlgorithmOid(algorithm) }),
            // NULL parameters (required for SHA algorithms)
          ],
        }),
        // hashedMessage
        new OctetString({ valueHex: toArrayBuffer(digest) }),
      ],
    });

    // Build TimeStampReq with certReq = TRUE to request TSA certificate in response
    const timeStampReqWithCertReq = new Sequence({
      value: [
        new Integer({ value: 1 }), // version
        messageImprint, // messageImprint
        // reqPolicy omitted - skip
        new Integer({ value: Number(nonceValue & BigInt(0x7fffffff)) }), // nonce
        new AsnBoolean({ value: true }), // certReq = TRUE (request TSA cert in response)
      ],
    });

    return new Uint8Array(timeStampReqWithCertReq.toBER(false));
  }

  /**
   * Parse an RFC 3161 TimeStampResp and extract the TimeStampToken.
   *
   * TimeStampResp ::= SEQUENCE {
   *   status          PKIStatusInfo,
   *   timeStampToken  TimeStampToken OPTIONAL
   * }
   *
   * PKIStatusInfo ::= SEQUENCE {
   *   status        PKIStatus,
   *   statusString  PKIFreeText OPTIONAL,
   *   failInfo      PKIFailureInfo OPTIONAL
   * }
   *
   * PKIStatus ::= INTEGER {
   *   granted                (0),
   *   grantedWithMods        (1),
   *   rejection              (2),
   *   waiting                (3),
   *   revocationWarning      (4),
   *   revocationNotification (5)
   * }
   */
  private parseTimestampResponse(data: Uint8Array): Uint8Array {
    const asn1 = fromBER(toArrayBuffer(data));

    if (asn1.offset === -1) {
      throw new TimestampError("Failed to parse timestamp response: invalid ASN.1");
    }

    const response = asn1.result;

    if (!(response instanceof Sequence) || response.valueBlock.value.length < 1) {
      throw new TimestampError("Invalid timestamp response structure");
    }

    // Get status from PKIStatusInfo
    const statusInfo = response.valueBlock.value[0];
    if (!(statusInfo instanceof Sequence) || statusInfo.valueBlock.value.length < 1) {
      throw new TimestampError("Invalid PKIStatusInfo structure");
    }

    const status = statusInfo.valueBlock.value[0];
    if (!(status instanceof Integer)) {
      throw new TimestampError("Invalid PKIStatus");
    }

    const statusValue = status.valueBlock.valueDec;

    // Check status: 0 = granted, 1 = grantedWithMods
    if (statusValue !== 0 && statusValue !== 1) {
      // Try to extract error message
      let errorMessage = `TSA rejected request with status ${statusValue}`;

      if (statusInfo.valueBlock.value.length > 1) {
        // statusString might be present
        const statusString = statusInfo.valueBlock.value[1];
        if (statusString instanceof Sequence && statusString.valueBlock.value.length > 0) {
          // PKIFreeText is SEQUENCE OF UTF8String
          const firstString = statusString.valueBlock.value[0];

          if (
            firstString &&
            "valueBlock" in firstString &&
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            "value" in (firstString as any).valueBlock
          ) {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            errorMessage += `: ${(firstString as any).valueBlock.value}`;
          }
        }
      }

      throw new TimestampError(errorMessage);
    }

    // Extract TimeStampToken (second element in response)
    if (response.valueBlock.value.length < 2) {
      throw new TimestampError("Timestamp response missing TimeStampToken");
    }

    const timeStampToken = response.valueBlock.value[1];

    // The TimeStampToken is a ContentInfo containing SignedData
    // Return it as-is (DER encoded)
    return new Uint8Array(timeStampToken.toBER(false));
  }
}
