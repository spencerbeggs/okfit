---
"@okfit/lsp": patch
---

## Maintenance

* The editor's absent-value test for the legacy `timestamp` and the derived status now uses `Concept.isAbsent` from `@okfit/core`, with no change in behaviour (#466)
* The editor reads a concept's frontmatter fence with `FrontmatterSource.split(text, { bom: "skip" })` instead of slicing off a leading BOM and shifting offsets back, with every range unchanged
