/**
 * AWS KMS signer.
 *
 * Signs with an RSA, ECC or ML-DSA key held in AWS Key Management Service. The
 * private key stays in KMS: only the digest is sent, or for ML-DSA the CMS
 * signed attributes.
 */

import { toArrayBuffer } from "#src/helpers/buffer.ts";
import { fromBER } from "asn1js";
import * as pkijs from "pkijs";

import { buildCertificateChain } from "../aia";
import { isMlDsaAlgorithm, ML_DSA_DIGESTS } from "../ml-dsa";
import { CertificateChainError, KmsSignerError } from "../types";
import type {
  DigestAlgorithm,
  KeyType,
  MlDsaAlgorithm,
  SignatureAlgorithm,
  Signer,
} from "../types";
import { hashData } from "../utils";

const ALGORITHM_PREFIX = {
  "RSASSA-PKCS1-v1_5": "RSASSA_PKCS1_V1_5",
  "RSA-PSS": "RSASSA_PSS",
  ECDSA: "ECDSA",
} as const satisfies Record<Exclude<SignatureAlgorithm, MlDsaAlgorithm>, string>;

const DIGEST_BITS = { "SHA-256": "256", "SHA-384": "384", "SHA-512": "512" } as const;
const DIGESTS = ["SHA-256", "SHA-384", "SHA-512"] as const satisfies DigestAlgorithm[];

/** The one KMS signing algorithm of an ML-DSA key: pure ML-DSA with an empty context */
const ML_DSA_SIGNING_ALGORITHM = "ML_DSA_SHAKE_256";

/** KMS takes a RAW message of 4096 bytes at most. CMS signed attributes are far smaller. */
const MAX_RAW_MESSAGE = 4096;

type AwsSigningAlgorithm =
  | `${(typeof ALGORITHM_PREFIX)[keyof typeof ALGORITHM_PREFIX]}_SHA_${(typeof DIGEST_BITS)[DigestAlgorithm]}`
  | typeof ML_DSA_SIGNING_ALGORITHM;

function awsSigningAlgorithm(
  signatureAlgorithm: SignatureAlgorithm,
  digestAlgorithm: DigestAlgorithm,
): AwsSigningAlgorithm {
  return isMlDsaAlgorithm(signatureAlgorithm)
    ? ML_DSA_SIGNING_ALGORITHM
    : `${ALGORITHM_PREFIX[signatureAlgorithm]}_SHA_${DIGEST_BITS[digestAlgorithm]}`;
}

/**
 * The two KMS calls the signer makes. The `KMS` class of `@aws-sdk/client-kms`
 * matches it, and so does a small client written for a runtime without the SDK.
 */
export interface AwsKmsClient {
  getPublicKey(input: { KeyId: string }): Promise<{
    PublicKey?: Uint8Array;
    KeySpec?: string;
    KeyUsage?: string;
    SigningAlgorithms?: string[];
  }>;
  sign(input: {
    KeyId: string;
    Message: Uint8Array;
    MessageType: "DIGEST" | "RAW";
    SigningAlgorithm: AwsSigningAlgorithm;
  }): Promise<{ Signature?: Uint8Array }>;
}

export interface AwsKmsSignerOptions {
  /** Key id, key ARN, alias name or alias ARN of an asymmetric signing key */
  keyId: string;

  /** DER-encoded X.509 certificate issued for this KMS key */
  certificate: Uint8Array;

  /** Certificate chain [intermediate, ..., root] (optional) */
  certificateChain?: Uint8Array[];

  /** Build certificate chain via AIA extensions (default: false) */
  buildChain?: boolean;

  /** Timeout for AIA chain building in ms (default: 15000) */
  chainTimeout?: number;

  /** AWS region of the key, for the default client (default: the region chain of the AWS SDK) */
  region?: string;

  /** KMS client (default: a `KMS` client with the default credential chain) */
  client?: AwsKmsClient;

  /** Padding for an RSA key (default: "RSASSA-PKCS1-v1_5"). Ignored for an ECC key. */
  rsaPadding?: "RSASSA-PKCS1-v1_5" | "RSA-PSS";
}

const KEY_SPECS: Record<string, KeyType> = {
  RSA_2048: "RSA",
  RSA_3072: "RSA",
  RSA_4096: "RSA",
  ECC_NIST_P256: "EC",
  ECC_NIST_P384: "EC",
  ECC_NIST_P521: "EC",
  ML_DSA_44: "ML-DSA",
  ML_DSA_65: "ML-DSA",
  ML_DSA_87: "ML-DSA",
};

const ML_DSA_KEY_SPECS: Record<string, MlDsaAlgorithm> = {
  ML_DSA_44: "ML-DSA-44",
  ML_DSA_65: "ML-DSA-65",
  ML_DSA_87: "ML-DSA-87",
};

function certificatePublicKey(certificate: Uint8Array): Uint8Array {
  const asn1 = fromBER(toArrayBuffer(certificate));

  if (asn1.offset === -1) {
    throw new KmsSignerError("Failed to parse certificate");
  }

  const cert = new pkijs.Certificate({ schema: asn1.result });

  return new Uint8Array(cert.subjectPublicKeyInfo.toSchema().toBER(false));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

async function defaultClient(region?: string): Promise<AwsKmsClient> {
  try {
    return new (await import("@aws-sdk/client-kms")).KMS(region ? { region } : {});
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;

    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw new KmsSignerError(
        "@aws-sdk/client-kms is required. Install with: npm install @aws-sdk/client-kms",
      );
    }

    throw error;
  }
}

/** AWS SDK errors carry the exception type in `name`. */
function describeError(error: unknown, keyId: string): string {
  const name = error instanceof Error ? error.name : "";

  if (name === "NotFoundException") {
    return `Key not found: ${keyId}. Check the key id and the region.`;
  }

  if (name === "AccessDeniedException") {
    return `Permission denied for key: ${keyId}. The caller needs kms:GetPublicKey and kms:Sign.`;
  }

  if (name === "DisabledException" || name === "KMSInvalidStateException") {
    return `Key is not enabled: ${keyId}.`;
  }

  return error instanceof Error ? error.message : String(error);
}

/**
 * Signer that uses AWS KMS for signing operations.
 *
 * Supports RSA (2048, 3072, 4096), NIST ECC (P-256, P-384, P-521) and ML-DSA
 * (44, 65, 87) keys with the key usage SIGN_VERIFY. An ECC key signs with one
 * digest only, set by its curve: pass that `digestAlgorithm` to `pdf.sign()`
 * for P-384 (SHA-384) and P-521 (SHA-512). An ML-DSA key signs the CMS signed
 * attributes themselves. The digest of the document is SHA-512 by default;
 * ML-DSA-44 and ML-DSA-65 also take the weaker digests that RFC 9882 allows.
 *
 * @example
 * ```typescript
 * const signer = await AwsKmsSigner.create({
 *   keyId: "alias/document-seal",
 *   certificate: certificateDer,
 * });
 *
 * const pdf = await PDF.load(pdfBytes);
 * const { bytes } = await pdf.sign({ signer });
 * ```
 */
export class AwsKmsSigner implements Signer {
  private constructor(
    private readonly client: AwsKmsClient,
    /** The key id, ARN or alias the signer was created with */
    readonly keyId: string,
    readonly certificate: Uint8Array,
    readonly certificateChain: Uint8Array[],
    readonly keyType: KeyType,
    readonly signatureAlgorithm: SignatureAlgorithm,
    /** The digests this key can sign with the chosen signature algorithm */
    readonly digestAlgorithms: readonly DigestAlgorithm[],
  ) {}

  /**
   * Create a signer for a KMS key and the certificate issued for it.
   *
   * @throws {KmsSignerError} if the key cannot sign or the certificate is for another key
   */
  static async create(options: AwsKmsSignerOptions): Promise<AwsKmsSigner> {
    const { keyId } = options;
    const client = options.client ?? (await defaultClient(options.region));

    let key: Awaited<ReturnType<AwsKmsClient["getPublicKey"]>>;

    try {
      key = await client.getPublicKey({ KeyId: keyId });
    } catch (error) {
      throw new KmsSignerError(
        `Failed to initialize KMS signer: ${describeError(error, keyId)}`,
        error instanceof Error ? error : undefined,
      );
    }

    if (key.KeyUsage !== "SIGN_VERIFY") {
      throw new KmsSignerError(
        `Key cannot sign: ${keyId}. Its key usage is ${key.KeyUsage}, not SIGN_VERIFY.`,
      );
    }

    const keyType = KEY_SPECS[key.KeySpec ?? ""];

    if (!keyType) {
      throw new KmsSignerError(`Unsupported KMS key spec for PDF signing: ${key.KeySpec}`);
    }

    if (!key.PublicKey || !sameBytes(key.PublicKey, certificatePublicKey(options.certificate))) {
      throw new KmsSignerError(
        "Certificate public key does not match KMS key. " +
          "Ensure the certificate was issued for this KMS key.",
      );
    }

    let signatureAlgorithm: SignatureAlgorithm = options.rsaPadding ?? "RSASSA-PKCS1-v1_5";

    if (keyType === "EC") {
      signatureAlgorithm = "ECDSA";
    } else if (keyType === "ML-DSA") {
      signatureAlgorithm = ML_DSA_KEY_SPECS[key.KeySpec ?? ""];
    }

    // For ML-DSA the digest is only that of the message digest attribute. KMS never sees it.
    const digests: readonly DigestAlgorithm[] = isMlDsaAlgorithm(signatureAlgorithm)
      ? ML_DSA_DIGESTS[signatureAlgorithm]
      : DIGESTS;
    const digestAlgorithms = digests.filter(digest =>
      key.SigningAlgorithms?.includes(awsSigningAlgorithm(signatureAlgorithm, digest)),
    );

    if (digestAlgorithms.length === 0) {
      throw new KmsSignerError(`Key does not support ${signatureAlgorithm}: ${keyId}`);
    }

    let certificateChain = options.certificateChain ?? [];

    if (options.buildChain) {
      try {
        certificateChain = await buildCertificateChain(options.certificate, {
          existingChain: certificateChain,
          timeout: options.chainTimeout,
        });
      } catch (error) {
        if (!(error instanceof CertificateChainError)) {
          throw error;
        }

        console.warn(`Could not complete certificate chain via AIA: ${error.message}`);
      }
    }

    return new AwsKmsSigner(
      client,
      keyId,
      options.certificate,
      certificateChain,
      keyType,
      signatureAlgorithm,
      digestAlgorithms,
    );
  }

  /**
   * Hash `data` here and have KMS sign the digest. KMS returns an ECDSA
   * signature in DER, the form CMS takes. An ML-DSA key signs `data` itself.
   *
   * @throws {KmsSignerError} if the key cannot sign with `algorithm`
   */
  async sign(data: Uint8Array, algorithm: DigestAlgorithm): Promise<Uint8Array> {
    if (!this.digestAlgorithms.includes(algorithm)) {
      throw new KmsSignerError(
        `Digest algorithm mismatch: this KMS key signs with ${this.digestAlgorithms.join(", ")}, ` +
          `but ${algorithm} was requested`,
      );
    }

    // ML-DSA signs the message itself
    const raw = isMlDsaAlgorithm(this.signatureAlgorithm);

    if (raw && data.length > MAX_RAW_MESSAGE) {
      throw new KmsSignerError(
        `KMS signs a message of ${MAX_RAW_MESSAGE} bytes at most with ML-DSA, not ${data.length}`,
      );
    }

    let signature: Uint8Array | undefined;

    try {
      ({ Signature: signature } = await this.client.sign({
        KeyId: this.keyId,
        Message: raw ? data : await hashData(data, algorithm),
        MessageType: raw ? "RAW" : "DIGEST",
        SigningAlgorithm: awsSigningAlgorithm(this.signatureAlgorithm, algorithm),
      }));
    } catch (error) {
      throw new KmsSignerError(
        `Failed to sign with KMS: ${describeError(error, this.keyId)}`,
        error instanceof Error ? error : undefined,
      );
    }

    if (!signature) {
      throw new KmsSignerError("KMS did not return a signature");
    }

    return new Uint8Array(signature);
  }
}
