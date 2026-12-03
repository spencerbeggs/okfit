---
"@okfit/ai-plugins": patch
---

## Maintenance

- The hook bundles are rebuilt on Effect 4.2.0 and the matching shell parser, which reads assignment tildes, `[[ ]]` tests and `case` patterns as bash 5.3 does. The access guard still denies every write it denied before.
