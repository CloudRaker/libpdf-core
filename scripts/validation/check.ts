/**
 * Writes PDFs with the library and checks them with independent tools. Run it
 * through scripts/validation/run.sh, which installs and starts the tools.
 *
 * The rule: a document made from nothing has no problem. A document made from
 * a fixture has no problem that the fixture does not have. A case can list
 * problems that are expected, with the reason.
 *
 * Usage: bun scripts/validation/check.ts [--only <part of a case name>]
 *                                        [--checker <name>] [--model 1.7|2.0]
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";

import { PDF, PinnedKeyVerifier } from "../../src/index.ts";
import { issueCertificate } from "../../src/test-pki.ts";
import { CASES, type Case, type Output } from "./cases.ts";

const run = promisify(execFile);

const { values: args } = parseArgs({
  options: {
    model: { type: "string", default: "1.7" },
    only: { type: "string" },
    checker: { type: "string" },
  },
});
const OUT = ".validation";
const FILES = `${OUT}/files`;
const BASELINES = `${OUT}/baselines`;
/** The most problems that the report prints for one case */
const MAX_LINES = 6;

/** A PDF on disk, with what a checker needs to open and judge it */
interface Target {
  name: string;
  path: string;
  /** Where the reports of the tools go, with no extension: never next to a fixture */
  reports: string;
  bytes: Uint8Array;
  password?: string;
  signed?: Output["signed"];
}

interface Checker {
  name: string;
  /** Signature checkers have no baseline: they run on signed outputs only */
  signaturesOnly?: boolean;
  /** Null when the tool is installed, or why the checker cannot run */
  unavailable(): Promise<string | null>;
  /** The problems of the file, one line each. Throws when the tool cannot open it. */
  problems(target: Target): Promise<string[]>;
}

/** The tool did not open the PDF, for example a fixture that only a lenient reader opens */
class UnreadableError extends Error {}

async function command(file: string, argv: string[]): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await run(file, argv, { maxBuffer: 64 * 1024 * 1024 });

    return { code: 0, output: `${stdout}\n${stderr}` };
  } catch (error) {
    if (isRecord(error) && typeof error.code === "number") {
      return { code: error.code, output: `${String(error.stdout)}\n${String(error.stderr)}` };
    }

    throw error;
  }
}

async function installed(file: string, argv: string[] = ["--version"]): Promise<string | null> {
  try {
    await command(file, argv);

    return null;
  } catch {
    return `${file} is not installed`;
  }
}

/** The lines of a tool's output that match, without the name of the file */
function lines(output: string, pattern: RegExp, target?: Target): string[] {
  const text = target ? output.replaceAll(target.path, "file") : output;

  return [...new Set(text.split("\n").map(line => line.trim()))].filter(line => pattern.test(line));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Arlington PDF Model, with the veraPDF REST service
// ─────────────────────────────────────────────────────────────────────────────

const ARLINGTON = process.env.ARLINGTON_URL ?? "http://127.0.0.1:8080";

interface RuleSummary {
  ruleStatus: string;
  object: string;
  description: string;
}

function isRuleSummary(value: unknown): value is RuleSummary {
  return (
    isRecord(value) &&
    typeof value.object === "string" &&
    typeof value.ruleStatus === "string" &&
    typeof value.description === "string"
  );
}

/** The rule summaries of a veraPDF report, wherever the service put them */
function ruleSummaries(report: unknown): RuleSummary[] {
  if (Array.isArray(report)) {
    return report.flatMap(ruleSummaries);
  }

  if (!isRecord(report)) {
    return [];
  }

  if (Array.isArray(report.ruleSummaries)) {
    return report.ruleSummaries.filter(isRuleSummary);
  }

  return Object.values(report).flatMap(ruleSummaries);
}

const arlington: Checker = {
  name: "arlington",
  unavailable: async () => {
    try {
      await fetch(`${ARLINGTON}/api/profiles/ids`);

      return null;
    } catch {
      return `no veraPDF Arlington service at ${ARLINGTON}`;
    }
  },
  problems: async target => {
    const body = new FormData();

    body.append("file", new Blob([target.bytes.slice()], { type: "application/pdf" }), "file.pdf");

    const response = await fetch(`${ARLINGTON}/api/validate/arlington${args.model}`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body,
    });

    if (!response.ok) {
      throw new Error(`the service answered ${response.status}`);
    }

    const report: unknown = await response.json();
    const text = JSON.stringify(report);

    await writeFile(`${target.reports}.arlington.json`, JSON.stringify(report, null, 2));

    if (!text.includes('"passedRules"')) {
      throw new UnreadableError(
        /"exceptionMessage":"([^"]*)"/.exec(text)?.[1] ?? "no reason given",
      );
    }

    return ruleSummaries(report)
      .filter(summary => summary.ruleStatus === "FAILED")
      .map(summary => `${summary.object}: ${summary.description}`);
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Structure and rendering
// ─────────────────────────────────────────────────────────────────────────────

const qpdf: Checker = {
  name: "qpdf",
  unavailable: () => installed("qpdf"),
  problems: async target => {
    const { code, output } = await command("qpdf", [
      "--check",
      ...(target.password === undefined ? [] : [`--password=${target.password}`]),
      target.path,
    ]);

    if (/invalid password/.test(output)) {
      throw new UnreadableError("qpdf needs a password");
    }

    // 0: no problem. 3: warnings. 2: errors.
    return code === 0
      ? []
      : lines(output, /^(WARNING|ERROR)|: (warning|error)|damaged|operation/i, target);
  },
};

const mupdf: Checker = {
  name: "mupdf",
  unavailable: () => installed("mutool", ["-v"]),
  problems: async target => {
    const { code, output } = await command("mutool", [
      "draw",
      ...(target.password === undefined ? [] : ["-p", target.password]),
      "-r",
      "36",
      "-F",
      "png",
      "-o",
      "/dev/null",
      target.path,
    ]);

    if (/cannot authenticate password|needs a password/.test(output)) {
      throw new UnreadableError("mutool needs a password");
    }

    const found = lines(output, /^(warning|error):/, target);

    return code !== 0 && found.length === 0 ? [`mutool draw exited with ${code}`] : found;
  },
};

const ghostscript: Checker = {
  name: "ghostscript",
  unavailable: () => installed("gs"),
  problems: async target => {
    const { code, output } = await command("gs", [
      "-q",
      "-dNOPAUSE",
      "-dBATCH",
      "-dSAFER",
      "-sDEVICE=nullpage",
      ...(target.password === undefined ? [] : [`-sPDFPassword=${target.password}`]),
      target.path,
    ]);

    if (/requires a password|Password did not work/i.test(output)) {
      throw new UnreadableError("gs needs a password");
    }

    const found = lines(output, /\S/, target);

    return code !== 0 && found.length === 0 ? [`gs exited with ${code}`] : found;
  },
};

const poppler: Checker = {
  name: "poppler",
  unavailable: () => installed("pdftoppm", ["-v"]),
  problems: async target => {
    const directory = await mkdtemp(join(tmpdir(), "poppler-"));

    try {
      const { code, output } = await command("pdftoppm", [
        "-r",
        "36",
        ...(target.password === undefined ? [] : ["-opw", target.password]),
        target.path,
        join(directory, "page"),
      ]);

      if (/Incorrect password/.test(output)) {
        throw new UnreadableError("pdftoppm needs a password");
      }

      // A font that is not installed is about the machine, not about the file
      const found = lines(output, /Error|Warning/, target).filter(
        line => !line.includes("Couldn't find a font for"),
      );

      return code !== 0 && found.length === 0 ? [`pdftoppm exited with ${code}`] : found;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Signatures
// ─────────────────────────────────────────────────────────────────────────────

const PDFSIGN = process.env.PDFSIGN ?? "pdfsign";

async function trustFiles(target: Target): Promise<string[]> {
  const files: string[] = [];

  for (const [index, der] of (target.signed?.trusted ?? []).entries()) {
    const file = `${target.reports}.trust${index}.der`;

    await writeFile(file, der);
    files.push(file);
  }

  return files;
}

const dss: Checker = {
  name: "dss",
  signaturesOnly: true,
  unavailable: () =>
    Promise.resolve(
      process.env.DSS_CLASSPATH ? null : "EU DSS is not built (DSS_CLASSPATH is not set)",
    ),
  problems: async target => {
    const { code, output } = await command(process.env.DSS_JAVA ?? "java", [
      "-cp",
      (await readFile(process.env.DSS_CLASSPATH ?? "", "utf8")).trim(),
      "Validate",
      target.path,
      ...(await trustFiles(target)),
    ]);

    await writeFile(`${target.reports}.dss.txt`, output);

    if (code !== 0) {
      return [`EU DSS failed: ${lines(output, /Exception|Error/)[0] ?? `exit ${code}`}`];
    }

    const rows = output
      .split("\n")
      .map(line => line.split("\t"))
      .filter(row => row[0] === "signature" || row[0] === "timestamp");
    const found: string[] = [];
    const formats = rows.filter(row => row[0] === "signature").map(row => row[3]);
    const expected = target.signed?.formats ?? [];

    if (formats.join(", ") !== expected.join(", ")) {
      found.push(`signature formats are [${formats.join(", ")}], not [${expected.join(", ")}]`);
    }

    // EU DSS lists a document timestamp by itself only when no signature is under it
    const timestamps = rows.filter(row => row[0] === "timestamp").length;
    const standalone = expected.length === 0 ? (target.signed?.timestamps ?? 0) : 0;

    if (timestamps !== standalone) {
      found.push(`${timestamps} timestamps with no signature, not ${standalone}`);
    }

    for (const [kind, indication, subIndication] of rows) {
      if (indication !== "TOTAL_PASSED" && indication !== "PASSED") {
        found.push(`${kind} is ${indication} (${subIndication})`);
      }
    }

    return found;
  },
};

const pdfsign: Checker = {
  name: "pdfsign",
  signaturesOnly: true,
  unavailable: () => installed(PDFSIGN, []),
  problems: async target => {
    const { output } = await command(PDFSIGN, [
      "verify",
      "-allow-untrusted-roots",
      "-trust-signature-time",
      target.path,
    ]);

    await writeFile(`${target.reports}.pdfsign.json`, output);

    let report: unknown;

    try {
      report = JSON.parse(output.slice(output.indexOf("{")));
    } catch {
      return [`pdfsign failed: ${output.trim().split("\n")[0]}`];
    }

    const signers = isRecord(report) && Array.isArray(report.signers) ? report.signers : [];
    const found: string[] = [];
    const count = (target.signed?.formats.length ?? 0) + (target.signed?.timestamps ?? 0);

    if (signers.length !== count) {
      found.push(`${signers.length} signatures, not ${count}`);
    }

    for (const signer of signers) {
      if (isRecord(signer) && signer.Valid !== true) {
        const errors = Array.isArray(signer.Errors) ? signer.Errors : [];

        found.push(
          `signature is not valid: ${errors.map(error => (isRecord(error) ? String(error.Msg) : "")).join("; ")}`,
        );
      }
    }

    return found;
  },
};

const CHECKERS = [arlington, qpdf, mupdf, ghostscript, poppler, dss, pdfsign].filter(
  checker => !args.checker || checker.name === args.checker,
);

// ─────────────────────────────────────────────────────────────────────────────
// Cases
// ─────────────────────────────────────────────────────────────────────────────

/** Numbers change between a fixture and its output: object numbers, offsets */
const normalize = (problem: string) => problem.replaceAll(/\d+/g, "N");

const baselines = new Map<string, Promise<Set<string> | null>>();

/** The problems of a fixture for one checker, or null when the tool cannot open it */
function baseline(checker: Checker, base: string, password?: string): Promise<Set<string> | null> {
  const key = `${checker.name} ${base}`;
  let known = baselines.get(key);

  if (!known) {
    known = (async () => {
      const path = `fixtures/${base}`;

      try {
        const found = await checker.problems({
          name: base,
          path,
          reports: `${BASELINES}/${base.replaceAll("/", "-")}`,
          bytes: new Uint8Array(await readFile(path)),
          password,
        });

        return new Set(found.map(normalize));
      } catch (error) {
        if (error instanceof UnreadableError) {
          return null;
        }

        throw error;
      }
    })();
    baselines.set(key, known);
  }

  return known;
}

interface Result {
  name: string;
  error?: string;
  unexpected: string[];
  expected: number;
  inherited: number;
  notes: Set<string>;
}

async function check(testCase: Case, checkers: Checker[]): Promise<Result> {
  const result: Result = {
    name: testCase.name,
    unexpected: [],
    expected: 0,
    inherited: 0,
    notes: new Set(),
  };

  try {
    const made = await testCase.make();
    const output: Output = made instanceof Uint8Array ? { bytes: made } : made;
    const target: Target = {
      name: testCase.name,
      path: `${FILES}/${testCase.name}.pdf`,
      reports: `${FILES}/${testCase.name}.pdf`,
      bytes: output.bytes,
      password: output.password,
      signed: output.signed,
    };
    const expected = Object.keys(testCase.expected ?? {});

    // An empty text is a part of each line: the case would never fail
    if (expected.some(part => part.trim() === "")) {
      throw new Error("an expected problem has no text");
    }

    await writeFile(target.path, target.bytes);

    for (const checker of checkers) {
      if (checker.signaturesOnly && !target.signed) {
        continue;
      }

      let found: string[];

      try {
        found = await checker.problems(target);
      } catch (error) {
        found = [`cannot check: ${error instanceof Error ? error.message : String(error)}`];
      }

      const inherited =
        testCase.base && !checker.signaturesOnly
          ? await baseline(checker, testCase.base, testCase.basePassword)
          : new Set<string>();

      if (inherited === null) {
        result.notes.add(`${checker.name} cannot read the fixture`);
      }

      for (const problem of found) {
        const line = `${checker.name}: ${problem}`;

        if (inherited?.has(normalize(problem))) {
          result.inherited++;
        } else if (expected.some(part => line.includes(part))) {
          result.expected++;
        } else {
          result.unexpected.push(line);
        }
      }
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// The reverse: pdfsign signs, the library verifies
// ─────────────────────────────────────────────────────────────────────────────

const pem = (label: string, der: Uint8Array) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der)
    .toString("base64")
    .replaceAll(/(.{64})/g, "$1\n")}\n-----END ${label}-----\n`;

const derOfPem = (text: string) =>
  new Uint8Array(Buffer.from(text.replaceAll(/-----[^-]+-----|\s/g, ""), "base64"));

async function pdfsignSigns(name: string, certificate: string, key: string): Promise<Result> {
  const result: Result = { name, unexpected: [], expected: 0, inherited: 0, notes: new Set() };
  const path = `${FILES}/${name}.pdf`;

  try {
    const { code, output } = await command(PDFSIGN, [
      "sign",
      "-tsa",
      "",
      "-certType",
      "ApprovalSignature",
      "fixtures/basic/rot0.pdf",
      path,
      certificate,
      key,
    ]);

    if (code !== 0) {
      throw new Error(`pdfsign sign failed: ${output.trim()}`);
    }

    const bytes = new Uint8Array(await readFile(path));
    const verifier = new PinnedKeyVerifier([derOfPem(await readFile(certificate, "utf8"))]);

    if ((await verifier.verify(bytes)) === null) {
      result.unexpected.push("PinnedKeyVerifier does not verify the signature of pdfsign");
    }

    const changed = bytes.slice();

    changed[20] ^= 1;

    if ((await verifier.verify(changed)) !== null) {
      result.unexpected.push("PinnedKeyVerifier verifies the file after a change of one byte");
    }

    await (await PDF.load(bytes)).save();
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }

  return result;
}

async function reverseCases(): Promise<Result[]> {
  if (await pdfsign.unavailable()) {
    return [];
  }

  const ecdsa = await issueCertificate("libpdf validation ECDSA", { documentSigning: true });
  const key = new Uint8Array(await crypto.subtle.exportKey("pkcs8", ecdsa.keys.privateKey));

  await writeFile(`${OUT}/pki/ecdsa.crt`, pem("CERTIFICATE", ecdsa.der));
  await writeFile(`${OUT}/pki/ecdsa.key`, pem("PRIVATE KEY", key));

  return [
    await pdfsignSigns("pdfsign-signs-ecdsa", `${OUT}/pki/ecdsa.crt`, `${OUT}/pki/ecdsa.key`),
    await pdfsignSigns("pdfsign-signs-ml-dsa", `${OUT}/pki/mldsa.crt`, `${OUT}/pki/mldsa.key`),
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Report
// ─────────────────────────────────────────────────────────────────────────────

function report(result: Result): void {
  const notes = [
    ...result.notes,
    result.inherited ? `${result.inherited} from the fixture` : "",
    result.expected ? `${result.expected} expected` : "",
  ].filter(Boolean);
  const status = result.error ? "ERROR" : result.unexpected.length ? "FAIL " : "ok   ";

  console.log(`${status} ${result.name}${notes.length ? ` (${notes.join(", ")})` : ""}`);

  const shown = result.error ? [result.error] : result.unexpected;

  for (const line of shown.slice(0, MAX_LINES)) {
    console.log(`      ${line}`);
  }

  if (shown.length > MAX_LINES) {
    console.log(`      and ${shown.length - MAX_LINES} more`);
  }
}

await mkdir(FILES, { recursive: true });
await mkdir(BASELINES, { recursive: true });
await mkdir(`${OUT}/pki`, { recursive: true });

const checkers: Checker[] = [];

for (const checker of CHECKERS) {
  const reason = await checker.unavailable();

  if (reason) {
    console.log(`SKIP  ${checker.name}: ${reason}`);
  } else {
    checkers.push(checker);
  }
}

console.log(`Checkers: ${checkers.map(checker => checker.name).join(", ")}\n`);

const results: Result[] = [];

// One at a time: the checkers are single processes
for (const testCase of CASES.filter(c => !args.only || c.name.includes(args.only))) {
  const result = await check(testCase, checkers);

  report(result);
  results.push(result);
}

if (!args.checker || args.checker === "pdfsign") {
  for (const result of await reverseCases()) {
    if (!args.only || result.name.includes(args.only)) {
      report(result);
      results.push(result);
    }
  }
}

const failed = results.filter(result => result.error || result.unexpected.length);

console.log(
  `\n${results.length - failed.length} of ${results.length} cases have no new problem. ` +
    `Files and reports are in ${FILES}/.`,
);
process.exit(failed.length ? 1 : 0);
