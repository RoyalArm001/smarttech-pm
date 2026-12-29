# Antigravity Worklog — v2.2.4 High-Fidelity Excel Preview (Schema 031)

- **Date:** 2026-12-29
- **Base commit:** `7bb0ef1` (`v2.2.3`)
- **Version:** `2.2.4` (Schema unchanged at `031`, zero migrations/API/dependency/CSP changes)

## Root Cause
`v2.2.2` parsed Excel files through SheetJS CE 0.20.3 without `cellStyles`, stripped `xl/worksheets/_rels/*`, `xl/drawings/*`, and `xl/media/*`, returned raw unstyled text matrices, hid zoom controls, and forced generic table CSS (`min-width: 5rem`, `white-space: pre-wrap`).

## Changes
- `public/js/features/office-preview-worker.js`: zero-dependency strict OpenXML SpreadsheetML parser (widths, heights, merges, borders, fills, theme/tint/indexed colors, fonts, alignment, wrapText, rich text runs, tab colors, `showGridLines`, hidden rows/cols, cached formula results only, safe raster media extraction via magic bytes + dimension bounds); SheetJS CE `SSF.format` with `dd.mm.yyyy` dot escaping fix and `date1904` support; legacy `.xls` BIFF8 enhanced with widths/heights/merges/hidden flags.
- `public/js/features/file-preview.js`: rich CSSOM sheet renderer (CSP `style-src 'self'` compliant), DOM-measured 0px-drift `.xlsx-drawings-layer` overlay (zero `<img>` inside `<table>`), auto initial `Fit to width` (capped `<= 100%`), `Fit to window`, zoom `−`/`+`/`%` selector/reset, fullscreen re-fit, proportional CSS scaler wrapper, bottom worksheet tab bar synced with `<select>`. Preserved PDF, image, text, DOCX, and scrollable CSV viewers untouched.
- `public/styles/app.css`: Excel paper sheet styling (legible white sheet in both light & dark themes), clean ruler headers, border-collapse fidelity, worksheet tab bar, mobile toolbar wrapping.
- `public/js/core/i18n.js`: added 5 HY/RU/EN keys (`0` duplicates).
- `tests/browser/browser-file-preview.mjs`: scoped sheet selector to `select[aria-label="Лист"]` and verified worksheet tabs + Fit/Reset controls.

## Local Verification
- `attachment-preview.test.mjs` + `i18n-ui.test.mjs`: `4/4 PASS`
- `browser-file-preview.mjs`: `PASS`
- `browser-ui-local.mjs`: `PASS`
- `verify-excel-fidelity.mjs`: `PASS` (`0` errors, `0` CSP violations, `0px` mobile overflow, 7 before/after screenshots visually inspected)
- Note: LibreOffice / desktop Excel not installed locally, so comparison reference was the legacy `v2.2.3` table render (`BEFORE`) vs `v2.2.4` OOXML render (`AFTER`) alongside strict DOM/style/value assertions.
