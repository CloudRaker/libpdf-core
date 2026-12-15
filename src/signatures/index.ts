/**
 * Digital signatures module.
 *
 * Provides PDF signing and verification capabilities with support for:
 * - PAdES B-B through B-LTA signature levels
 * - PKCS#7 and CAdES signature formats
 * - Local (P12) and external (HSM, cloud) signers
 *
 * @example
 * ```typescript
 * import { P12Signer } from "@cloudraker/libpdf";
 *
 * const signer = await P12Signer.create(p12Bytes, "password");
 * const signedBytes = await pdf.sign({
 *   signer,
 *   reason: "I approve this document",
 * });
 * ```
 */

// Field name generation
export { generateUniqueName } from "../helpers/strings";
// AIA Chain Building
export { type AiaChainBuilderOptions, buildCertificateChain } from "./aia";
// LTV (Long-Term Validation) - DSS building and data gathering
export {
  DSSBuilder,
  LtvInspector,
  type LtvData,
  LtvDataGatherer,
  type LtvGathererOptions,
  type LtvWarning,
} from "./ltv";
// External signing
export { embedSignature, PreparedSignature } from "./prepared";
// Revocation
export {
  DefaultRevocationProvider,
  type DefaultRevocationProviderOptions,
  extractOcspResponderCerts,
} from "./revocation";
// Signers
export {
  CryptoKeySigner,
  type AwsKmsClient,
  AwsKmsSigner,
  type AwsKmsSignerOptions,
  GoogleKmsSigner,
  P12Signer,
  type P12SignerOptions,
  PemSigner,
} from "./signers";
// Timestamp
export { HttpTimestampAuthority, type HttpTimestampAuthorityOptions } from "./timestamp";
// Types
export type {
  ArchivalDataOptions,
  ArchivalDataResult,
  DigestAlgorithm,
  KeyType,
  MlDsaAlgorithm,
  LtvValidationData,
  PAdESLevel,
  PrepareSignatureOptions,
  RevocationProvider,
  SignatureAlgorithm,
  Signer,
  SignatureAppearance,
  SignOptions,
  SignResult,
  SignWarning,
  SubFilter,
  TimestampAuthority,
  TimestampOptions,
  TimestampResult,
  ValidationDataOptions,
  ValidationDataResult,
  VerifiedSignature,
} from "./types";
// Errors
export {
  CertificateChainError,
  KmsSignerError,
  PlaceholderError,
  RevocationError,
  SignatureError,
  SignerError,
  TimestampError,
} from "./types";
// Verification
export { PinnedKeyVerifier } from "./verifiers";
// Utilities (for advanced use cases)
export {
  extractCmsCertificates,
  extractTimestampCertificates,
  extractTimestampFromCms,
} from "./utils";
