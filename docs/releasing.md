# Releasing & version tags

## Release 0.7.2

All five packages remain versioned together. This release includes:

- Nullable optional MCP arguments, safe omission defaults and controlled argument errors.
- Workspace-binding safeguards in brain/checkpoint skills and installed-skill drift checks.
- Mandatory duplicate-search guidance before nonempty checkpoints, with regression coverage.
- Patched the workspace's transitive `ws` dependency to 8.23.4 for current DoS advisories.
- Native Codex, PI, OpenCode and DSH smoke runners, hot-reload documentation and
  a verifier for isolated real DSH Web tool traces.

Tests use synthetic vaults. Existing vault data, permissions and bindings are not
migrated or rewritten. Reconnect long-lived MCP processes after upgrading and
reload installed skills separately. Codex API reload is not proven to refresh
existing direct tool bindings. DSH Web retains a process-global MCP connection:
switching UI workspaces does not provide per-session routing or content isolation.
Native DSH plugin SDK constraints remain unchanged.

See [testing](testing.md), [hot reload](hot-reload.md) and
[compatibility](compatibility.md) for measured evidence and limitations.

## Release 0.7.1

Version 0.7.1 adds a fifth package, `@luisarg/memory-server`, to the
lockstep version, tarball validation and publish loops. It has no host SDK
dependency and ships `memory-vault` as a CLI rather than a plugin export.

The `v0.7.0` tag is retained as an unpublished attempt: CI rejected a stale
four-tarball count before publishing any stable npm version. Version 0.7.1
derives that count from the release package list and includes a regression test.

All five packages are versioned together. The modified integrations do not
overwrite 0.6.0 artifacts. PI/OpenCode share the standalone startup, including
safe first-vault initialization and the uv/pip fallback. Codex has native MCP
discovery, store/recall and bound/unbound workspace smoke coverage.

Native DSH plugin SDK constraints remain unchanged; this release does not claim
native DSH 0.4 plugin compatibility. Automatic capture remains DSH-specific.

A new package must be created through npm's authenticated first-publication
process and its Trusted Publisher configured. OIDC cannot create a nonexistent
package. A non-latest bootstrap prerelease can establish the package before CI
publishes the stable release with provenance. Do not assume adding a name to
the workflow completes that setup.

Run `node scripts/smoke-codex.mjs` with an installed compatible Codex CLI in
addition to CI checks. It verifies native MCP execution against synthetic data,
without requiring account credentials or making model calls.

How versions of this stack map to commits, and how to tag a new release.

## Release 0.6.0

All four npm packages remain versioned together:
`@luisarg/memory-mcp`, `@luisarg/memory-auto`, `@luisarg/memory-pi` and
`@luisarg/memory-opencode`.

- Opt-in, workspace-bound multi-vault routing with explicit read/write permissions,
  administrative setup and migration tools, and no implicit global fallback.
- One-call, bounded `get_context` recall and reconstructible OKF Markdown profiles.
- Consistent stored IDs across scans, full-text search, export and context, with
  bounded identity lookups and write-aware cache invalidation.
- Checkpoints reuse known context and tags, avoid routine read-back, and commit
  a vault only when explicitly requested.
- Bundled runtime and skill updates, plus synthetic routing, migration, profile,
  identity and packaging regression coverage.

Existing legacy vaults are not migrated automatically. Follow
[the multi-vault guide](multi-vault.md) for explicit administration, backups and
cutover. Reconnect existing MCP server processes after changing bindings or
upgrading runtime code; a new chat can reuse an older process and is not enough.
Do not repeat a successful checkpoint merely because another connection needs
reconnecting. Performance measurements and their limits are in
[the retrieval report](perf-retrieval.md).

## Tag scheme

One **annotated tag per suite release**, named `v<version>`:

```sh
git tag -a v0.1.3 <publish-commit> -F notes.md
git push origin v0.1.3
```

There is no tag per package: `@luisarg/memory-server`, `@luisarg/memory-mcp` and `@luisarg/memory-auto`
(the DSH plugins), `@luisarg/memory-pi` and `@luisarg/memory-opencode` (the host
adapters) are versioned in lockstep and published together, so a single tag
identifies all artifacts of that release. If the packages ever diverge, switch to
the `<package>@<version>` scheme (the Changesets convention) and keep `v*` for the
already-published releases listed below.

### The one rule that matters

**The tag points at the commit whose `package.json` versions actually reached
npm** — never at a later documentation or feature commit. npm records that
commit as `gitHead`, so:

```sh
curl -s https://registry.npmjs.org/@luisarg/memory-mcp \
  | python3 -c "import json,sys; print(json.load(sys.stdin)['versions']['0.1.2']['gitHead'])"
git rev-list -n1 v0.1.2   # must print the same SHA
```

That check is the whole point of tagging: it turns "which code is live?" into a
one-command answer. It also means release notes must not promise fixes that
landed after the publish commit (see the 0.1.1 note below).

## Publishing a release

Releases are published by CI, not from a laptop. Pushing an annotated tag
`v<version>` to `main` triggers `.github/workflows/publish.yml`, which builds,
tests, validates the tarballs and publishes all five packages to npm with a
provenance attestation.

```sh
# 1. bump every package.json in lockstep (all five packages)
pnpm release:bump 0.1.7
pnpm build && pnpm test && pnpm release:check

# 2. merge the bump to main through a PR after build-test, audit and secrets pass

# 3. tag the merged commit and push the tag
git tag -a v0.1.7 -m "Release 0.1.7" && git push origin v0.1.7
```

Then the workflow takes over:

1. fails fast if npm < 11.5.1 (Trusted Publishing requirement);
2. `release-check.mjs --tag v0.1.7 --strict` — tag, all package versions and
   HEAD must agree, and the tree must be clean;
3. packs every package with `npm pack --ignore-scripts` and validates each
   tarball (`check-tarball.mjs`): license and required bundled files present
   (DSH plugins ship the dist build and vault starter, adapters ship rewritten
   skills), no vault data or build residue;
4. `npm publish --access public --ignore-scripts` from each package directory,
   authenticated by OIDC. Publishing a tarball path does not use OIDC.
   A version already on npm is skipped, so a re-run resumes instead of failing;
5. verifies the published `gitHead` equals the tag's commit;
6. creates the GitHub Release for the tag.

If you must publish by hand (npm outage, hotfix), the equivalent manual path is
`pnpm -r build && pnpm pack` then `npm publish <tgz> --access public --otp=<code>`,
and only then tag — the tag must point at the commit whose `package.json`
versions actually reached npm.

### npm Trusted Publisher setup

Before pushing a release tag, register any new package and verify
the Trusted Publisher entry per package on npmjs.com → Settings. The `v0.3.1`
workflow published the DSH plugins but failed at `@luisarg/memory-pi`, leaving
both adapters on `0.3.0`.

| Setting | Value |
|---|---|
| Trusted Publisher → Provider | GitHub Actions |
| Organization or user | `Luisarg03` |
| Repository | `dsh-memory-vault` |
| Workflow filename | `publish.yml` |
| Environment name | `release` |
| Allowed actions | `npm publish` |
| Publishing access | *Require 2FA and disallow tokens* |

An authenticated maintainer can check each entry with `npm trust list <package>`.
If an entry is missing, it can be set from npmjs.com or with this command:

```sh
npm trust github <package> --file publish.yml --repo Luisarg03/dsh-memory-vault --env release --allow-publish
```

Changing trust settings requires npm authentication and 2FA. A mismatch between
these fields and the workflow can be reported as
`404 ... OIDC token exchange error - package not found` followed by `ENEEDAUTH`
— the package exists; it is the trust entry that does not match.

The last row is what removes the token: publishing authority flows only through
the OIDC exchange, and the workflow file is part of what npm verifies. **OIDC
cannot create a package that does not exist yet** — a brand-new package gets its
first version published manually with `--otp`, and OIDC takes over from the
second release onward.

### Security layers around the release

| Layer | Where | What it stops |
|---|---|---|
| No publish token anywhere; OIDC + provenance | npm settings + `publish.yml` | a leaked long-lived token publishing in your name |
| `id-token: write` only in the publish job; every other workflow is `contents: read` | `.github/workflows/*` | a compromised CI job minting release credentials |
| Tag push is the trigger; only admins can push tags | GitHub ruleset | writing to `main` alone cannot publish |
| `main` requires a PR and the `build-test` check | GitHub ruleset | unreviewed or red code reaching a release |
| Release job runs without a dependency cache | `publish.yml` (`package-manager-cache: false`, an input `setup-node` only honours from v7 on) | cache poisoning feeding the published artifact |
| Tarball contents validated before publish | `scripts/check-tarball.mjs` | vault data or `.venv`/`__pycache__` shipping to users |
| Actions pinned to commit SHAs, enforced repo-wide | workflows + `sha_pinning_required` | a retagged upstream action running unreviewed code |
| Secret scanning + push protection, plus a token-pattern grep in CI | GitHub settings + `security.yml` | credentials committed into the repo |

## Early release history

See [GitHub Releases](https://github.com/Luisarg03/dsh-memory-vault/releases)
and the npm registry for newer releases. A failed workflow can leave a tag or
individual packages published without a GitHub Release.

| Tag | Published (UTC) | npm | Publish commit | Notes |
|---|---|---|---|---|
| [`v0.1.0`](../../releases/tag/v0.1.0) | 2026-09-03 15:30 | `0.1.0` | `3141e9e` | First publish; scope rename `@dsh-memory` → `@luisarg`. Tarball without `server/` (7 files). Live ~9 h. |
| [`v0.1.1`](../../releases/tag/v0.1.1) | 2026-09-04 00:38 | `0.1.1` | `a1ccb5f` | Self-contained tarballs (25 files): Python server + vault starter bundled, first-boot bootstrap. Requires `uv`. |
| [`v0.1.2`](../../releases/tag/v0.1.2) | 2026-09-07 16:32 | `0.1.2` | `930b7f7` | `launcher.mjs` falls back to a pip venv when `uv` is absent (27 files). |
| [`v0.1.3`](../../releases/tag/v0.1.3) | 2026-09-12 17:35 | `0.1.3` | `9878fce` | SQLite `timeout=30` (a busy lock from the other MCP client surfaced as "corrupt database" at startup) + `UV_CACHE_DIR` default under the OS temp dir (28 files). |
| [`v0.1.4`](../../releases/tag/v0.1.4) | 2026-09-17 18:11 | `0.1.4` | `e862b23` | `dist/index.js` kept so the published entry points resolve (29 files). The npm Trusted Publisher was configured for this release; the verify step raced registry propagation and failed the job *after* a successful publish, so it took a second dispatch to create the Release. |
| [`v0.1.5`](../../releases/tag/v0.1.5) | 2026-09-17 18:53 | `0.1.5` | `6ebbd5f` | Bundled skills: `brain` + `checkpoint` in `memory-mcp`, `checkpoint-auto` in `memory-auto` (31 / 30 files). The verify step now polls the registry, so the release completed in a single dispatch. |
| [`v0.1.6`](../../releases/tag/v0.1.6) | 2026-09-19 17:46 | `0.1.6` | `f46608a` | Vault default moved to `~/.memories` (31 / 30 files). 0.1.5 resolved an unset path to `$DSH_HOME/memory-vault`, so a profile with no explicit patch — the normal case — wrote to an empty vault while the central zone sat unused. Fixed in both resolvers, both bundle patches and `cli.py`, guarded by `tests/default-path.spec.ts`; the server directory still follows `$DSH_HOME`. |
| [`v0.1.7`](../../releases/tag/v0.1.7) | 2026-09-19 18:25 | `0.1.7` | `40ef40c` | The server directory is refreshed on every boot (31 / 30 files). Until now the bootstrap copied it only when `server.py` was missing, so every install kept the Python code of the release that created it and no server fix could reach an existing user — including 0.1.6's own `cli.py`. Also: shipped skills corrected against the code (four triggers, only two of which queue a prompt; `memoryPath` default), `confidence` written on facts only, and PR CI now runs the root build so the packaged layout is tested before release day. |
| [`v0.1.8`](../../releases/tag/v0.1.8) | 2026-10-01 14:15 | `0.1.8` | `8becac7` | DSH 0.2 support. The peer ranges pinned `dsh-skill` / `dsh-llm` below `0.2.0-0`, so DSH 0.2.0-rc.x refused both plugins unless a per-version exemption was granted. This release widens the ranges with `>=0.2.0-rc.1 <0.3.0-0` and aligns deps with the 0.2.0-rc.2 runtime (cordis 4.0.4, schemastery 3.18.4), after verifying against the runtime that every imported symbol and listened event is unchanged. dsh-llm 0.2 dropped the catch-all `'plugin'` message source, so memory-auto declares its own `'memory-auto'` kind; the five event hooks got typing casts that make both typechecks green again. Installs on DSH 0.2 no longer need `allow-version` exemptions. |

Untagged on purpose: `3610064` (docs state of 0.1.0, pushed after its publish),
`861d54b` (central zone `~/.memories`), `1220f71` and the CI/doc commits before
`9878fce` — none published to npm; they ride along inside the next release tag.

## Pitfalls

- **pnpm `minimumReleaseAge` (3 days).** A freshly published version is not
  resolved by default, so an unpinned `dsh plugin add @luisarg/memory-mcp`
  silently installs the previous release. That is why the README pins an exact
  version. When bumping, keep the pin in sync or users get stale code.
- **Never retag a pushed tag.** Publishing is not reversible: `npm unpublish`
  is heavily restricted after 72 h. A wrong publish commit needs a new version,
  not a moved tag.
- **CI does not use npm tokens or OTPs.** Fix a failed OIDC publish by checking
  the package's Trusted Publisher settings, not by adding a token to CI.
- **The registry is eventually consistent.** Right after a publish the plain
  `GET /@luisarg/<pkg>` can still serve metadata without the new version;
  `npm view <pkg>@<version>` or a cache-busted request is authoritative.
- **An authenticated GitHub maintainer can inspect failed logs** with
  `gh run view <id> --log-failed`. The workflow creates the GitHub Release
  after the registry checks pass.
