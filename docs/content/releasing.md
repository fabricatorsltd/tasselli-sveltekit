# Release the packages

The nine packages are published to the public npm registry under the `@tasselli` scope, all at one version, by
[publish.yaml](../../.github/workflows/publish.yaml) with npm trusted publishing (OIDC). No npm token is stored in the
repository.

| Package | Before 0.2.0 (GitHub Packages) | Directory | Depends on (Kit) |
| --- | --- | --- | --- |
| `@tasselli/presentation` | new | `packages/tasselli-presentation` | none |
| `@tasselli/seo` | new | `packages/tasselli-seo` | none |
| `@tasselli/bff` | new | `packages/tasselli-bff` | presentation, seo (exact) |
| `@tasselli/ui-core` | new | `packages/tasselli-ui-core` | presentation (exact) |
| `@tasselli/sveltekit-presentation` | `@fabricatorsltd/tasselli-sveltekit-presentation` | `packages/tasselli-sveltekit-presentation` | `@tasselli/presentation` (exact) |
| `@tasselli/sveltekit-seo` | `@fabricatorsltd/tasselli-sveltekit-seo` | `packages/tasselli-sveltekit-seo` | `@tasselli/seo` (exact) |
| `@tasselli/sveltekit-bff` | `@fabricatorsltd/tasselli-sveltekit-bff` | `packages/tasselli-sveltekit-bff` | `@tasselli/bff`, sveltekit-presentation, sveltekit-seo (exact) |
| `@tasselli/sveltekit-tools` | `@fabricatorsltd/tasselli-sveltekit-tools` | `packages/tasselli-sveltekit-tools` | none |
| `@tasselli/sveltekit-ui` | `@fabricatorsltd/tasselli-sveltekit-ui` | `packages/tasselli-sveltekit-ui` | `@tasselli/ui-core` (exact), sveltekit-presentation (exact, optional peer) |

Publishing order follows the dependencies: presentation, seo, bff, sveltekit-presentation, sveltekit-seo, sveltekit-bff,
sveltekit-tools, ui-core, sveltekit-ui.

A package that npm does not know yet cannot have a trusted publisher. Before the tag of its first release an owner of the
scope follows [the first version of a package](#the-first-version-of-a-package).

## Preflight

```sh
npm ci
npm run build
npm run release:preflight -- --tag v<version>
```

The preflight (`scripts/release-preflight.mjs`) checks that the release is exactly the nine packages above (none
marked private), that they carry one version, that the tag names it, that every Kit dependency pins that exact
version, and that `license`, `repository` and `publishConfig` (the public registry, public access) are in place. It
packs each package, checks that every export target, `README.md` and `LICENSE` are in the tarball, and runs
`npm publish --dry-run` on each tarball in publishing order. It needs no npm login and publishes nothing. The
tarballs, `release.json` and `SHA256SUMS` land in `.artifacts/release`. `--out` changes the folder: it must be new,
empty or hold only a previous preflight's files, and never the repository root, the home folder or a folder above
them; the preflight deletes only its own earlier files there. A prerelease version goes to the `next` dist-tag and a
release to `latest`. A release below the version `latest` names goes to `release-X.Y`, so `latest` never moves back.

## Supply chain scan

[supply-chain.yaml](../../.github/workflows/supply-chain.yaml) runs the scan of the release every day on `main`. Run it by
hand on the branch of the release before the tag: a finding that appears only after the tag stops the release, and the fix
then needs a new version. The daily scan opens an issue when it has open findings or cannot finish, and closes it after a
clean one. The issue does not say what was found: the report is attached to the run.

## Patch releases

A version `X.Y.Z` is released from `main`, or from the branch `release/X.Y` when `main` already holds work for the next
version:

1. Fix the problem on `main`. For a security problem, keep the fix unpushed until the patch is ready.
2. Create `release/X.Y` from the last tag of that line, or use it if it exists, and cherry-pick the fix. A line whose
   last tag is older than this rule also needs the commit that added it: a tag runs the workflow of its own commit.
3. Raise the version, move the changelog entry to it, and push the branch. Its `ci` run must pass on that commit.
4. Tag that commit `vX.Y.Z` and push the tag. The gate refuses a commit on another line's branch.
5. Add the released changelog section to `main`.

## The publish workflow

A push of the tag `v<version>`, or a manual run on that tag, starts five jobs:

1. `gate` (read only): the ref is a `v<semver>` tag, its commit is on `main` or on the `release/X.Y` branch of that
   version, and the `ci` run of that commit on that branch passed. A release branch also needs an active branch ruleset
   on `refs/heads/release/*` that restricts creation, update, deletion and force pushes. The gate also reads the repository settings below and stops unless the `npmjs-push` environment exists with
   required reviewers and only `v*` tags deploying to it, and an active tag ruleset on `refs/tags/v*` restricts
   creation, update and deletion. Otherwise the run stops; fix the cause and run it again on the tag.
2. `pack` (read only): `npm ci --ignore-scripts`, build and the preflight with the tag. No install script of a dependency and no
   test runs here. The tarballs and `SHA256SUMS` are uploaded as the run's artifact, the one that is published.
3. `verify` (read only): `npm ci`, a build of its own, `test:dist`, unit tests and the preflight again. Its `SHA256SUMS` must be
   those of `pack`: otherwise the run stops, and the log shows which tarball differs. Both jobs name one exact version of Node,
   since another can compress the same files differently: raise the two together.
4. `supply-chain` (read only): EUProvGuard 1.4.0, pinned by SHA-256 in `scripts/supply-chain.sh`, scans the root `package-lock.json` (every
   workspace package and tool) against OSV and EUVD and runs its source analysis. Any open CVE, open source finding or
   incomplete scan stops the release; the SBOM and the text report are uploaded either way.
5. `publish`: waits in the `npmjs-push` environment for a reviewer. It checks out only the publish script and its
   rules, installs nothing, checks each tarball against `SHA256SUMS`, reads names and versions from the tarballs,
   checks them against the tag, and runs `npm publish` per tarball in dependency order. Only this job has
   `id-token: write`. A version already on the registry with the same bytes is skipped, so a run again after a partial
   release finishes it; one with other bytes stops the run. A set of tarballs other than the nine packages is refused
   before anything is published.

npm generates provenance for eligible trusted publishes from a public repository. It records it in the public Sigstore
log before the upload, and that log sometimes answers 500 (`TLOG_CREATE_ENTRY_ERROR`). The publish script then tries
again, up to four times with growing waits, and stops on any other error. If it still fails, rerun the failed
job: a rerun waits for a reviewer again.

What npm shows comes from each package: its `README.md` is the package page, so it links only to pages anyone can open,
and `homepage` names https://tassel.li/. `repository` identifies the GitHub repository used by the trusted publisher,
because a trusted publisher only accepts a package whose `repository.url` matches the repository it publishes from;
`bugs` is optional when no issue tracker is specified.

## Repository and npm settings

Set these up in this order, and the first two before the first `v*` tag is pushed. GitHub creates an environment that
a job names and that does not exist yet, without any protection; the gate refuses to go on in that case, but only the
settings themselves make the publish job wait for a reviewer.

- GitHub environment `npmjs-push`: required reviewers, deployment tags limited to `v*`, no branches. Name at least two reviewers,
  turn "Prevent self-review" on and "Allow administrators to bypass configured protection rules" off, so that a second person
  approves each release. The gate does not check these two.
- A tag ruleset on `refs/tags/v*` that restricts creation, update and deletion to maintainers.
- Before the first patch from a release branch: a branch ruleset on `refs/heads/release/*` that restricts creation,
  update, deletion and force pushes to maintainers.
- Per package on npmjs.com (Settings, Trusted publishing, GitHub Actions): organization `fabricatorsltd`, repository
  `tasselli-sveltekit`, workflow `publish.yaml`, environment `npmjs-push`, allowed action "npm publish". The environment
  name matters: a workflow edited to drop or rename the environment no longer matches the trusted publisher.
- After the first release through the workflow: Settings, Publishing access, "Require two-factor authentication and
  disallow tokens" per package.

## The first version of a package

npm creates a trusted publisher only for a package that exists
([npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust)), and a new one expires unless a publish through it succeeds
within 2 days ([trusted publishers](https://docs.npmjs.com/trusted-publishers)). The site cannot create a package: its name
comes from a first version that an owner of the scope puts in
[staging](https://docs.npmjs.com/staged-publishing). npm then publishes an empty `0.0.0-stage` under that name, which is
enough for the trusted publisher, and the staged content stays private. `@tasselli/presentation`, `@tasselli/seo`,
`@tasselli/bff` and `@tasselli/ui-core` got their names this way.

1. In a separate checkout, set the version of every package and of its Kit dependencies to `X.Y.Z-setup.0`, run
   `npm install --package-lock-only`, then the [preflight](#preflight) with `--tag vX.Y.Z-setup.0`. Do not commit, push or tag
   this version.
2. Stage the tarballs of the new packages alone, with npm 11.15 or later and 2FA:
   `npm stage publish <tarball> --tag next --access public`. The names appear once npm has validated them, after some minutes.
3. On the day of the release, and not before, add the trusted publisher of each new package, with the settings above.
4. Tag `vX.Y.Z` and let the workflow publish it within 2 days.
5. Reject the staged versions. Never approve one.

Never publish `X.Y.Z` itself by hand: the workflow stops at a version that npm holds with other bytes.
