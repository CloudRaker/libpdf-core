#!/usr/bin/env bash
#
# Setup AWS KMS test infrastructure for AwsKmsSigner integration tests.
#
# The keys are ephemeral: a KMS key costs 1 USD per month, prorated by the hour,
# and nothing once it is scheduled for deletion. `run` keeps the keys for about
# a minute. Signing with an asymmetric key is not in the free tier (about
# 0.15 USD per 10,000 requests; a test run makes about a dozen).
#
# This script creates:
# 1. Customer managed SIGN_VERIFY keys: RSA_2048, ECC_NIST_P256, ECC_NIST_P384, ML_DSA_65
# 2. A certificate for each key, signed by a throwaway local CA
# 3. An env file with the variables that the tests read
#
# Prerequisites:
# - aws CLI installed and authenticated
# - Permissions: kms:CreateKey, kms:TagResource, kms:GetPublicKey, kms:Sign,
#   kms:ScheduleKeyDeletion
# - OpenSSL 3.5 or later for the ML-DSA certificate
#
# Usage:
#   ./scripts/setup-aws-kms-test.sh run  [REGION]   Create keys, run the tests, delete the keys
#   ./scripts/setup-aws-kms-test.sh up   [REGION]   Create keys and certificates
#   ./scripts/setup-aws-kms-test.sh down            Schedule the keys of `up` for deletion
#
# Example:
#   ./scripts/setup-aws-kms-test.sh run us-east-2
#

set -euo pipefail

# ─────────────────────────────────────────────────────────────────────────────
# Configuration
# ─────────────────────────────────────────────────────────────────────────────

COMMAND="${1:-}"
export AWS_REGION="${2:-${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-2}}}"
KEY_SPECS=(RSA_2048 ECC_NIST_P256 ECC_NIST_P384 ML_DSA_65)

# Output directory for certificates and key ids (ignored by git)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUTPUT_DIR="$REPO_DIR/.aws-kms-test"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# ─────────────────────────────────────────────────────────────────────────────
# Helper Functions
# ─────────────────────────────────────────────────────────────────────────────

info() {
  echo -e "${GREEN}[INFO]${NC} $1"
}

warn() {
  echo -e "${YELLOW}[WARN]${NC} $1"
}

error() {
  echo -e "${RED}[ERROR]${NC} $1"
  exit 1
}

step() {
  echo -e "${BLUE}[STEP]${NC} $1"
}

usage() {
  sed -n '21,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 2
}

# ─────────────────────────────────────────────────────────────────────────────
# Validation
# ─────────────────────────────────────────────────────────────────────────────

validate() {
  step "Validating prerequisites..."

  command -v aws > /dev/null || error "aws CLI not found. Install from https://aws.amazon.com/cli/"
  command -v openssl > /dev/null || error "openssl not found"
  aws sts get-caller-identity > /dev/null 2>&1 || error "Not authenticated. Run: aws configure, or aws sso login"

  info "Region: $AWS_REGION"
}

# ─────────────────────────────────────────────────────────────────────────────
# Create Keys and Certificates
# ─────────────────────────────────────────────────────────────────────────────

up() {
  validate

  [[ -f "$OUTPUT_DIR/key-ids" ]] && error "Keys of an earlier run exist. Run: $0 down"

  mkdir -p "$OUTPUT_DIR"
  echo "export AWS_REGION=\"$AWS_REGION\"" > "$OUTPUT_DIR/env"

  # KMS gives no certificate. A throwaway CA signs one that carries the KMS
  # public key (-force_pubkey); the tests pin the key, not the CA.
  step "Creating a throwaway CA..."
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 \
    -keyout "$OUTPUT_DIR/ca.key" -out "$OUTPUT_DIR/ca.pem" -subj "/CN=LibPDF KMS Test CA" 2> /dev/null
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -keyout "$OUTPUT_DIR/request.key" -out "$OUTPUT_DIR/request.csr" -subj "/CN=LibPDF KMS Test" 2> /dev/null

  for spec in "${KEY_SPECS[@]}"; do
    step "Creating $spec key..."

    local key_id

    if ! key_id=$(aws kms create-key --key-spec "$spec" --key-usage SIGN_VERIFY \
      --description "LibPDF AwsKmsSigner test, safe to delete" \
      --tags TagKey=libpdf-test,TagValue=ephemeral \
      --query KeyMetadata.KeyId --output text 2> /dev/null); then
      warn "Cannot create a $spec key in $AWS_REGION: its tests stay skipped"
      continue
    fi

    echo "$key_id" >> "$OUTPUT_DIR/key-ids"

    aws kms get-public-key --key-id "$key_id" --query PublicKey --output text \
      | base64 -d > "$OUTPUT_DIR/$spec.pub.der"

    if ! openssl x509 -req -in "$OUTPUT_DIR/request.csr" \
      -force_pubkey "$OUTPUT_DIR/$spec.pub.der" -keyform DER \
      -CA "$OUTPUT_DIR/ca.pem" -CAkey "$OUTPUT_DIR/ca.key" -CAcreateserial -days 2 \
      -outform DER -out "$OUTPUT_DIR/$spec.cert.der" 2> /dev/null; then
      warn "openssl cannot make a certificate for $spec (ML-DSA needs OpenSSL 3.5): its tests stay skipped"
      continue
    fi

    echo "export TEST_AWS_KMS_${spec}_KEY=\"$key_id\"" >> "$OUTPUT_DIR/env"
    echo "export TEST_AWS_KMS_${spec}_CERT=\"$OUTPUT_DIR/$spec.cert.der\"" >> "$OUTPUT_DIR/env"
    info "$spec: $key_id"
  done
}

# ─────────────────────────────────────────────────────────────────────────────
# Delete Keys
# ─────────────────────────────────────────────────────────────────────────────

down() {
  if [[ ! -f "$OUTPUT_DIR/key-ids" ]]; then
    info "No keys to delete"
    return 0
  fi

  # shellcheck disable=SC1091
  source "$OUTPUT_DIR/env"
  step "Scheduling keys for deletion..."

  local failed=0

  while read -r key_id; do
    # 7 days is the shortest window. A key that waits for deletion costs nothing and cannot sign.
    if aws kms schedule-key-deletion --key-id "$key_id" --pending-window-in-days 7 > /dev/null 2>&1; then
      info "$key_id: pending deletion"
    else
      warn "$key_id: not scheduled. Check it in the KMS console"
      failed=1
    fi
  done < "$OUTPUT_DIR/key-ids"

  # Keep the key ids when a deletion failed, so that `down` can run again
  [[ "$failed" == 0 ]] && rm -rf "$OUTPUT_DIR"

  return 0
}

# ─────────────────────────────────────────────────────────────────────────────
# Output Summary
# ─────────────────────────────────────────────────────────────────────────────

summary() {
  echo ""
  echo "═══════════════════════════════════════════════════════════════════════════"
  echo -e "${GREEN}Setup Complete!${NC}"
  echo "═══════════════════════════════════════════════════════════════════════════"
  echo ""
  echo "To run integration tests, set these environment variables:"
  echo ""
  echo -e "${YELLOW}$(cat "$OUTPUT_DIR/env")${NC}"
  echo ""
  echo "Or: source $OUTPUT_DIR/env"
  echo ""
  echo "Then run:"
  echo ""
  echo "  bun x vitest run --project node src/signatures/signers/aws-kms.test.ts"
  echo ""
  echo -e "${YELLOW}The keys cost money until you run: $0 down${NC}"
  echo ""
}

case "$COMMAND" in
  up)
    up
    summary
    ;;
  down)
    down
    ;;
  run)
    trap down EXIT
    up
    # shellcheck disable=SC1091
    source "$OUTPUT_DIR/env"
    step "Running the tests..."
    (cd "$REPO_DIR" && bun x vitest run --project node src/signatures/signers/aws-kms.test.ts)
    ;;
  *)
    usage
    ;;
esac
