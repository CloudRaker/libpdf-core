# Reference Libraries

Git submodules of other PDF libraries, used as references during development. Nothing here is built, tested, linted or shipped.

## Primary references

| Folder    | Library        | Language   | License    | Use for                                           |
| --------- | -------------- | ---------- | ---------- | ------------------------------------------------- |
| `pdfjs`   | Mozilla pdf.js | JavaScript | Apache-2.0 | Parsing strategies, malformed PDF handling        |
| `pdf-lib` | pdf-lib        | TypeScript | MIT        | API patterns, generation                          |
| `pdfbox`  | Apache PDFBox  | Java       | Apache-2.0 | Feature coverage, edge cases, brute-force recovery |
| `dss`     | EU DSS         | Java       | LGPL-2.1   | PAdES signing and validation                      |

## Quirk references

Added for the cross-library audit of quirk workarounds. Use them to see how another reader or writer treats a file that breaks the rules.

| Folder         | Library      | Language | License                 | Use for                                           |
| -------------- | ------------ | -------- | ----------------------- | ------------------------------------------------- |
| `qpdf`         | qpdf         | C++      | Apache-2.0              | Structure repair, xref recovery, object streams   |
| `mupdf`        | MuPDF        | C        | AGPL-3.0                | Repair, lexer leniency, fonts                     |
| `pdfium`       | PDFium       | C++      | BSD-3-Clause            | What Chrome accepts                               |
| `poppler`      | Poppler      | C++      | GPL-2.0                 | Lexer and xref leniency, text extraction          |
| `pypdf`        | pypdf        | Python   | BSD-3-Clause            | Lenient reading, incremental writes               |
| `pdfminer.six` | pdfminer.six | Python   | MIT                     | Text extraction, CMaps, layout                    |
| `pyhanko`      | pyHanko      | Python   | MIT                     | Signatures, incremental updates, LTV, DocMDP      |
| `hexapdf`      | HexaPDF      | Ruby     | AGPL-3.0                | Clean object model, validation with auto-correct  |
| `pdfcpu`       | pdfcpu       | Go       | Apache-2.0              | Validation rules, relaxed mode                    |
| `pdfpig`       | PdfPig       | C#       | Apache-2.0              | Text extraction, font parsing                     |
| `openpdf`      | OpenPDF      | Java     | LGPL-2.1 or MPL-2.0     | iText 4 lineage, forms                            |
| `pdfsharp`     | PDFsharp     | C#       | MIT                     | Generation, object writing                        |
| `lopdf`        | lopdf        | Rust     | MIT                     | Small parser, object model                        |
| `pdfsign`      | pdfsign      | Go       | BSD-2-Clause            | Signing and validation, ML-DSA, interop checks    |

## License rule

Read these libraries to learn what a file does and how others cope with it. Do not copy or translate their code. This matters most for `mupdf`, `hexapdf` and `poppler` (AGPL and GPL): describe the behaviour in your own words, then write the code from the PDF specification.

## Usage

The quirk references are shallow clones. Fetch only what you need:

```bash
# The four primary references
git submodule update --init checkouts/pdfjs checkouts/pdf-lib checkouts/pdfbox checkouts/dss

# One more
git submodule update --init --depth 1 checkouts/qpdf

# All of them, about 1.3 GB
git submodule update --init --depth 1
```

Do not pass `--recursive`: `mupdf` has large submodules of its own that are of no use here.
