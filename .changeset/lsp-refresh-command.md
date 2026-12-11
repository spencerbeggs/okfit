---
"@okfit/lsp": minor
---

## Features

* The `okfit.lsp.refresh` command takes the same arguments and gives the same answer as `okfit.lsp.revalidate` (`{ roots }`), and runs the same full revalidate with a refresh request. Every check that reads outside the bundle, git history for one, runs again whatever its refresh policy says, for that revalidate only. An edit-tier revalidate leaves the request for the next full one.
