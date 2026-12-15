#!/bin/sh
#
# Checks the PDFs that the library writes with independent tools. The cases are
# in scripts/validation/cases.ts, the checkers in scripts/validation/check.ts.
#
#   Arlington PDF Model (veraPDF)   object dictionaries: keys, types, values
#   qpdf --check                    file structure: xref, streams, updates
#   MuPDF, Ghostscript, Poppler     content streams, fonts, images (rendering)
#   EU DSS, pdfsign                 signatures: validity and PAdES level
#   pdfsign                         the reverse: it signs, the library verifies
#
# Usage: ./scripts/validation/run.sh [--only <part of a case name>]
#                                    [--checker <name>] [--model 1.7|2.0]
#
# Needs docker (or podman as docker). The script runs itself in the image
# verapdf/arlington, where it installs the other tools. The first run
# downloads them and builds two small programs; .validation/ keeps the builds.

set -eu

cd "$(dirname "$0")/../.."

JAR=/opt/verapdf-rest/verapdf-rest-arlington.jar
PDFSIGN_COMMIT=78fc1e9aa0992c3bcc3a0eef68dd7998ff089507
OUT="$PWD/.validation"

if [ ! -f "$JAR" ]; then
  exec docker run --rm -v "$PWD":/work -w /work --entrypoint sh verapdf/arlington \
    scripts/validation/run.sh "$@"
fi

apk add -q bash curl libstdc++ libgcc qpdf mupdf-tools ghostscript poppler-utils \
  openssl go maven openjdk17 >/dev/null

if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1
  export PATH="$HOME/.bun/bin:$PATH"
fi

mkdir -p "$OUT/bin" "$OUT/pki"

# pdfsign has no main package: build scripts/validation/pdfsign/main.go with it
if [ ! -x "$OUT/bin/pdfsign" ] || [ "$(cat "$OUT/bin/pdfsign.commit" 2>/dev/null)" != "$PDFSIGN_COMMIT" ]; then
  build="$OUT/build/pdfsign"
  rm -rf "$build" && mkdir -p "$build"
  cp scripts/validation/pdfsign/main.go "$build/"
  (
    cd "$build"
    export GOFLAGS=-mod=mod GOPATH="$OUT/go" GOCACHE="$OUT/go/cache" GOTOOLCHAIN=auto
    go mod init libpdf.validation/pdfsign >/dev/null 2>&1
    go get "github.com/digitorus/pdfsign@$PDFSIGN_COMMIT" >/dev/null 2>&1
    go build -o "$OUT/bin/pdfsign" .
  )
  echo "$PDFSIGN_COMMIT" >"$OUT/bin/pdfsign.commit"
fi

# EU DSS: compile scripts/validation/dss and keep its class path
JAVA17=$(dirname "$(dirname "$(readlink -f "$(ls /usr/lib/jvm/java-17-openjdk/bin/java)")")")
if [ ! -f "$OUT/dss.classpath" ] || [ scripts/validation/dss/pom.xml -nt "$OUT/dss.classpath" ] ||
  [ scripts/validation/dss/src/main/java/Validate.java -nt "$OUT/dss.classpath" ]; then
  JAVA_HOME="$JAVA17" mvn -q -f scripts/validation/dss/pom.xml -Dmaven.repo.local="$OUT/m2" \
    compile dependency:build-classpath \
    -Dmdep.outputFile="$OUT/dss.classpath.tmp"
  printf '%s:%s' "$PWD/scripts/validation/dss/target/classes" "$(cat "$OUT/dss.classpath.tmp")" \
    >"$OUT/dss.classpath"
fi
export DSS_JAVA="$JAVA17/bin/java" DSS_CLASSPATH="$OUT/dss.classpath" PDFSIGN="$OUT/bin/pdfsign"

# An ML-DSA-65 key and certificate that pdfsign and the library can both read
if [ ! -f "$OUT/pki/mldsa.crt" ]; then
  openssl genpkey -algorithm ML-DSA-65 -provparam ml-dsa.output_formats=seed-only \
    -out "$OUT/pki/mldsa.key" 2>/dev/null
  openssl req -x509 -new -key "$OUT/pki/mldsa.key" -out "$OUT/pki/mldsa.crt" \
    -subj "/CN=libpdf validation ML-DSA" -days 3650 \
    -addext keyUsage=critical,digitalSignature,nonRepudiation \
    -addext extendedKeyUsage=1.3.6.1.5.5.7.3.36 2>/dev/null
fi

(cd "$(dirname "$JAR")" && exec java -jar "$JAR" server) >"$OUT/verapdf.log" 2>&1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT
export ARLINGTON_URL=http://127.0.0.1:8080

tries=0
until curl -fs "$ARLINGTON_URL/api/profiles/ids" >/dev/null 2>&1; do
  tries=$((tries + 1))

  if [ "$tries" -gt 60 ]; then
    echo "The veraPDF Arlington service did not start. See $OUT/verapdf.log" >&2
    exit 1
  fi

  sleep 1
done

bun install --frozen-lockfile >/dev/null 2>&1

bun scripts/validation/check.ts "$@"
