---
"@okfit/ai-plugins": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#445](https://github.com/spencerbeggs/okfit/issues/445).

* The session-start hook handles a project that declares a bundle set with no bundle of its own. It says so, and lists each bundle with its state, access and path, rather than naming a bundle root.
* The edit-time validate hook validates a file edited in any present bundle of a set, using the bundle list from `okfit context`, including a mounted bundle of a project that has a bundle of its own. A file outside every present bundle is still ignored.
* A file edited in a read-only bundle gets a note that the edit should not have been made in this repository.
