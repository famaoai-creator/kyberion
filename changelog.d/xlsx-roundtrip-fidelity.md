---
category: Fixed
---

- **XLSX round-trip preserves shared formulas and row styles** — `media:xlsx_extract` → `media:xlsx_render` on a workbook saved by Excel or Google Sheets could write invalid worksheet attributes. The extractor read a cell's type from the `<f t="shared">` inside it (writing the invalid `t="shared"` on `<c>`) and a row's style from `spans="1:17"`; attributes are now read from the element's own opening tag. Shared and array formulas keep `t` / `ref` / `si` (new `XlsxCell.formulaType`, `formulaRef`, `formulaSharedIndex`), so dependents such as `<f t="shared" si="0"/>` survive.
- **Dropdowns, furigana and row defaults survive the round-trip** — the worksheet `<extLst>` (x14 list validations that reference another sheet), `<phoneticPr>` and `<sheetFormatPr>` are kept (`XlsxWorksheet.extensions`, `phoneticPrXml`, `sheetFormatPrXml`), and `<hyperlinks>` is written after `<dataValidations>` as the schema requires.
- **Raw parts are carried only while something references them** — the engine regenerates the workbook relationships, so `calcChain.xml` and Google Sheets `xl/metadata` (no content type) are no longer copied in; root relationships the engine does not write (e.g. `docMetadata/docMark.xml`) are kept with the source's content type. `xr6` on `workbook.xml` uses its registered namespace.
- **Cell comments reach the file** — `xlsx_render` no longer drops `comments`, `hyperlinks` and `legacyDrawingRId` while normalising the design, and notes are sized to their text.
