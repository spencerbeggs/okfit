---
"@okfit/mcp": patch
---

## Maintenance

* The text cleaning of a mounted bundle's names and messages now comes from the kit's `UntrustedText`, shared with the language server: a joiner between pictographs is kept, a lone surrogate becomes U+FFFD and the blank fillers become a space; ids and paths still lose only breaks, controls, bidi and TAG characters
* The two envelopes of `validate_bundle` and `stale_report` that carry no `ok` are declared so
