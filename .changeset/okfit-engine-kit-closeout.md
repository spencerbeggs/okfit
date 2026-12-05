---
"@okfit/engine": patch
---

## Bug Fixes

* A pull request whose head is a fork, or whose head repository was deleted, is refused instead of rebuilt
* A conflict file that is a link counts as unresolved, so settle does not call it resolved
* Settle refuses the move instead of losing a write made to a carried path before the switch: the checkout is switched with git's conditional checkout, which compares each carried path with what settle read, and a path it cannot hash refuses the move

## Refactoring

* The checkout lock, the conflict-marker count, the lease push, the commit reads and the check of what a checkout move would overwrite now come from the kit's `@effected/files` and `@effected/git`
* Text from another repository is cleaned by the kit's `UntrustedText`: a joiner between pictographs is kept, a lone surrogate becomes U+FFFD, the blank fillers become a space, and `cappedLine`, `stripHidden` and `withoutUnsafe` are gone from the exports
