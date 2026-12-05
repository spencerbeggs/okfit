---
"@okfit/ai-plugins": patch
---

## Maintenance

* The settle monitor runs its child through the kit's `runBounded`, with the same one-megabyte output cap and the same SIGTERM then SIGKILL on the child's process group
