# SARIF samples

SARIF 2.1.0 files for the scanner-findings tests (spec/claim-format.md, DRAFT D.15). **Each file
was written by hand for the tests. None was captured from a run of the scanner it names**, so a
scanner version that writes another shape is not covered here. Their `tool.driver.version` is
`0.0.0-handwritten` to say so.

| File | `tool.driver.name` | Results | Counted as D.15 counts them |
| --- | --- | --- | --- |
| `zizmor.sarif` | `zizmor` | 3: 2 `warning` (`unpinned-uses`), 1 `error` (`template-injection`) | 3 |
| `osv-scanner.sarif` | `osv-scanner` | 1 `warning` | 1 |

`zizmor.sarif` carries the string `DUNSTAN-CANARY-7f3a9c` in every member a checker must not
read: each result's message, location, snippet, fingerprint and property bag, and each rule's
description. The tests check that it appears nowhere in a record, in the printed output or in the
advisory section.
