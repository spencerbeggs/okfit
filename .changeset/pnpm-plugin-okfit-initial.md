---
"@okfit/pnpm-plugin-okfit": minor
---

## Features

### The `okfit` catalog as a pnpm config dependency

`@okfit/pnpm-plugin-okfit` is a new pnpm config dependency that serves every published `@okfit/*` package as a catalog, so a workspace pins its okfit packages through one plugin version.

```bash
pnpm add --config @okfit/pnpm-plugin-okfit
```

```json
{
  "devDependencies": {
    "@okfit/plugin": "catalog:okfit"
  }
}
```

* `catalog:okfit` carries each package at its current release (`^X.Y.Z`), for dependencies
* `catalog:okfit:peers` floors each range to its minor (`^X.Y.0`), for peer dependencies
* `@okfit/*` is added to `minimumReleaseAgeExclude`, so a new okfit release installs the day it ships
