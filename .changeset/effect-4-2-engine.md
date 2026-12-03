---
"@okfit/engine": patch
---

## Maintenance

- Runs on Effect 4.2.0. File reads and writes keep their declared error types: a failed atomic write or read still surfaces as the same `PlatformError`-based errors as before.
- `bundles submit` names a consumer repository in its `Okfit-Consumer` trailer only when GitHub's answer gives both `visibility: "public"` and `private: false`. An older GitHub Enterprise answer with no `visibility` field now counts as not public.
