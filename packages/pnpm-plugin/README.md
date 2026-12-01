# @okfit/pnpm-plugin-okfit

A pnpm [config dependency](https://pnpm.io/config-dependencies) that serves
the `okfit` catalog: every published `@okfit/*` package at its current
release. Install it once and the okfit packages your workspace uses move
together when you bump the plugin.

## Install

```bash
pnpm add --config @okfit/pnpm-plugin-okfit
```

pnpm records it under `configDependencies` in `pnpm-workspace.yaml`.

## Usage

Reference the catalog from any `package.json` in the workspace:

```json
{
  "devDependencies": {
    "@okfit/plugin": "catalog:okfit"
  }
}
```

Two catalogs are served:

| Catalog | Use in | Ranges |
| --- | --- | --- |
| `okfit` | `dependencies`, `devDependencies` | `^X.Y.Z`, the current release |
| `okfit:peers` | `peerDependencies` | `^X.Y.0`, floored to the minor |

A catalog entry in your own `pnpm-workspace.yaml` wins over a served one.

The plugin also adds `@okfit/*` to `minimumReleaseAgeExclude`, so a fresh
okfit release installs the day it ships.

## License

[MIT](LICENSE)
