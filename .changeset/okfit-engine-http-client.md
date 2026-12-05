---
"@okfit/engine": patch
---

## Maintenance

* `SubmitGitHub.layer` now provides Effect's `FetchHttpClient.layer` when it connects, because `@effected/github` 0.37 sends requests through Effect's `HttpClient`. Requests still go through the global `fetch`, and the public API and behavior are unchanged.
