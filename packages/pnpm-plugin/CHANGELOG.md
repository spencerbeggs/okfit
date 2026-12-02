# @okfit/pnpm-plugin-okfit

## 0.1.1

### Maintenance

#### Updates 6 catalog:okfit versions

- `@okfit/cli` ^0.19.1 -> ^0.20.0 (peer ^0.20.0)
- `@okfit/engine` ^0.24.1 -> ^0.25.0 (peer ^0.25.0)
- `@okfit/lsp` ^0.9.1 -> ^0.9.2 (peer ^0.9.0)
- `@okfit/mcp` ^0.14.2 -> ^0.14.3 (peer ^0.14.0)
- `@okfit/plugin` ^0.6.3 -> ^0.6.4 (peer ^0.6.0)
- `@okfit/profiles` ^0.16.3 -> ^0.16.4 (peer ^0.16.0)

## 0.1.0

### Features

#### The `okfit` catalog as a pnpm config dependency

- `@okfit/pnpm-plugin-okfit` is a new pnpm config dependency that serves every published `@okfit/*` package as a catalog, so a workspace pins its okfit packages through one plugin version.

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

- `catalog:okfit` carries each package at its current release (`^X.Y.Z`), for dependencies
- `catalog:okfit:peers` floors each range to its minor (`^X.Y.0`), for peer dependencies
- `@okfit/*` is added to `minimumReleaseAgeExclude`, so a new okfit release installs the day it ships
