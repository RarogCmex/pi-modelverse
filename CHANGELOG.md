# Changelog

Entries are read by pi 1.5.0 and shown under "Extension Updates" on the first fresh
launch after the package version grows. Headings must stay in the `## [x.y.z]` form —
pi's parser (`dist/utils/changelog.js`) only recognises a version triple.

## [0.1.5] — 2026-11-03

**Re-verified against pi 1.5.0** (2026-11-03): `npm run typecheck` clean, **79/79**
offline tests green, and `pi -ne -e <repo> --offline --list-models modelverse` prints
the same catalog under the configured key's grants. No code change was needed: the
package imports no TypeBox builder, so the 1.5.0 `Type` break does not reach it.

- **First `CHANGELOG.md`.** pi 1.5.0 reads `<package>/CHANGELOG.md` (or
  `pi.changelogPath`) and shows entries newer than the last seen version on the first
  fresh launch; a git package only moves when `version` grows, hence the patch bump.
  `pi.changelogPath` is not set — the file is at the package root, which pi reads by
  default.
- **Not adopted from 1.5.0, deliberately.** This package registers no tools, so the
  pi-schema validation change and its coercion rules do not reach it. `keyText()`/
  `keyHint()` need a custom tool renderer (none is registered); `blocked` on
  `ctx.ui.custom()` needs an inline custom UI (`/login modelverse` uses `ui.select`/
  `ui.input`); `pi.exec()` `maxBuffer`/`truncated` is moot because `pi.exec()` is never
  called; `Usage.cost.totalFromProvider` and `responseModel` are filled by the host
  runtime; GPT-6.1 Terra, the models.dev v2 catalog and the changed host defaults are
  host catalogs, not this gateway's; MCP OAuth client registration does not apply.
  `collapseChangelog` is a host setting that starts working on its own now that the
  changelog exists.

## [0.1.4] — 2026-10-22

Re-verified on pi 1.4.0; key grants are now enforced in the provider catalog
(`getModels`/`getAllModels`), not only in `filterModels`.

## [0.1.3] — 2026-10-13

Re-verified on pi 1.2.0; live discovery points at pi's effective provider `baseUrl`
(`RefreshModelsContext.baseUrl`); the anonymous-listing drift (a junk key now gets a
public 128-id list) is documented.

## [0.1.2] — 2026-10-06

Re-verified on pi 1.0.4: typecheck clean and the offline suite green.

## [0.1.1] — 2026-09-30

`engines.node` raised to 22.19.0 — the floor the host actually sets; the pi 0.99.1
verification is recorded.

## [0.1.0] — 2026-09-24

Initial release: three-protocol routing (anthropic / responses / chat), grant-aware
discovery and the CNY catalog with tiered pricing.
