# vendor/pdfjs

Mozilla PDF.js, vendored so the documents viewer works with no internet.

- Upstream: pdfjs-dist
- Version: 6.3.289
- Licence: Apache-2.0 (see LICENSE)
- Build: the **legacy** build, which is transpiled for older browsers. The
  venue iPad may be several iOS versions behind, and the legacy build is what
  keeps it working there.

## Why these files and not others

- `pdf.min.mjs` - the library itself.
- `pdf.worker.min.mjs` - the parser, which PDF.js runs in a Web Worker. It is
  a separate file by design and must be served alongside; without it nothing
  renders.
- `standard_fonts/` - glyph data for the 14 standard PDF fonts. A PDF that
  names Helvetica without embedding it renders blank text without these, which
  is common in documents produced by simple tools.

## Deliberately left out

- `cmaps/` (1.6 MB) - only needed for CJK text. Staff training and reset
  documents are in English. If a CJK document ever renders blank, copy
  `cmaps/` in from the same pdfjs-dist version and set `cMapUrl` next to
  `standardFontDataUrl` in control_section/documents.js.
- `.map` source maps and the non-minified builds - build-time debugging aids
  that would triple the shipped size.

## Upgrading

There is no local patch on these files, unlike vendor/mediamtx/reader.js.
Replace them wholesale from a newer pdfjs-dist and update the version above.
Do not drop below 4.2.67: earlier versions carry CVE-2024-4367, where a
crafted font in a PDF can run arbitrary JavaScript in the page.
