# Agent contributor guide

Hive Monitor is a GNOME Shell extension written in JavaScript (ES modules and
GObject Introspection). It supports GNOME Shell 45–50. Keep changes compatible
with all six versions.

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, live testing, and pull
request guidelines. Keep pull requests focused and use `main` as the PR base.
Sign every commit for the Developer Certificate of Origin with `git commit -s`;
the sign-off must match the commit author.

## Repository map

The extension reads status from a kubestellar/hive instance and can file ideas
as GitHub issues.

| Path | Purpose |
| --- | --- |
| `extension.js` | Panel indicator, status polling, and the New Idea dialog |
| `prefs.js` | Preferences window and settings bindings |
| `hiveClient.js` | Hive widget status requests |
| `githubClient.js` | GitHub issue requests and repository validation |
| `ideaValidation.js` | Checks for the New Idea dialog fields |
| `statusRenderer.js` | Maps a hive status reply to panel text and icon names |
| `credentials.js` | Stores the tokens and the session in the `keyring` through libsecret |
| `metadata.json` | Extension UUID, schema ID, and supported Shell versions |
| `schemas/` | GSettings XML; compiled schema files are build output |
| `tests/test_extension.py` | Python tests for metadata, schema, and selected logic |
| `tests/test_widget.cjs` | Node tests for widget status and display logic |
| `tests/behavior.cjs` | Node tests for the extension and the HTTP clients |
| `tests/github_client.cjs` | Node tests for the GitHub issue request and its replies |
| `tests/keyring.cjs` | Node tests for `credentials.js` and for the move of old tokens from GSettings |
| `tests/test_idea_validation.mjs` | Node tests for `ideaValidation.js` |
| `tests/test_status_renderer.mjs` | Node tests for `statusRenderer.js` |
| `tests/gnome-runtime.cjs` | GNOME test doubles for the Node tests; holds no tests |
| `docs/observability.md` | Logs and diagnostic events |
| `runbooks/client-diagnostics.md` | Steps to diagnose client failures |

## Checks

Run these commands from the repository root before submitting a pull request:

```bash
# Run the Python and Node tests.
python3 -m unittest discover -s tests -v
node --experimental-vm-modules --test 'tests/*.cjs' 'tests/*.mjs'

# Install dependencies and check JavaScript lint.
npm ci --ignore-scripts
npm run lint

# Validate the schema and metadata.
glib-compile-schemas --strict --dry-run schemas/
python3 -m json.tool metadata.json > /dev/null

# Check extension packaging.
gnome-extensions pack --force --extra-source=schemas/ \
  --extra-source=hiveClient.js --extra-source=githubClient.js \
  --extra-source=ideaValidation.js \
  --extra-source=statusRenderer.js --extra-source=credentials.js
```

The Python tests use the standard library. Some tests check source text or
copy selected logic. The Node tests use Shell, Soup, and libsecret doubles. These tests
do not run GJS, GTK, Soup, libsecret, or GNOME Shell.
Report any check you cannot run and the reason in the PR.
Do not commit ZIP packages, `schemas/gschemas.compiled`, or `__pycache__/`.

For live testing, compile the schema with `glib-compile-schemas schemas/` and
follow the setup steps in CONTRIBUTING.md. On first install, log out and back
in before you enable the extension. On Wayland, GNOME Shell cannot restart
in place. After JavaScript changes, disable and enable the extension.

For UI or client changes, check status refresh, preferences, errors, and
extension disable/enable in a GNOME session. Test idea submission only against
a repository you have permission to use. Record the Shell versions you test;
a passing test suite does not prove support across all six versions.
Keep credentials out of logs, tests, issues, and PRs.

## CI and pull requests

The `CI` workflow runs the Python tests, the Node tests in `tests/`, metadata
and schema checks, and JavaScript syntax checks. The `JavaScript lint` workflow
runs ESLint. CI does not test packaging or the live Shell UI. Include local
check results and any manual desktop checks in the PR.

The `actions-security` workflow checks the workflow files. It runs
`gh actions-lock --verify`, which fails when `.github/workflows/actions.lock`
does not match the `uses:` references, and it runs `zizmor`. When you add or
change a `uses:` reference, update the lock file and commit it in the same PR.
The workflow installs the same `gh` extension at the same version:

```bash
gh extension install github/gh-actions-lock --pin v0.4.1
gh actions-lock
```

The `Prose` workflow checks Markdown with the shared Simplified Technical
English linter and the `.ste-budget` limit. To run the same budget check locally,
clone [tuna-os/.github](https://github.com/tuna-os/.github) alongside this
repository and run:

```bash
node ../.github/.github/actions/ste-lint/ste-lint.mjs --summary
node ../.github/.github/actions/ste-lint/ste-lint.mjs --max "$(cat .ste-budget)"
```

Do not raise `.ste-budget` to make a check pass. Resolve failed checks and
review feedback before merge. Maintainers handle approval and merge; agents
must not merge their own PRs or bypass write gates.

## Working alongside Hive

This repository is worked by Hive, an automated agent fleet that claims
issues labelled `stage/010-actionable` + `approved-direction`. If you are
an agent that is not Hive, feed and unblock that pipeline rather than
running a parallel one. Canonical guidance:
<https://github.com/tuna-os/.github/blob/main/AGENTS.md#working-alongside-hive>

- Don't implement or open a PR covering a `stage/010-actionable` +
  `approved-direction` issue unless James explicitly directs you to;
  skip anything with a live `hive:claim`, `stage/020-claimed`, or
  `stage/030-pr-in-progress`.
- Shape Hive-ready issues (problem, evidence, scope, acceptance
  checklist) instead of writing parallel PRs, and never add
  `approved-direction` to your own filings — that is a human signal.
- An open PR covering an issue locks Hive out of it
  (`stage/040-covered-by-pr`), even if red or abandoned: land promptly
  or close it and release the issue. Resolve review threads promptly.
- Be CI-light: never re-run a full suite to check greenness (cancelled
  ≠ failed), don't push no-op branch updates, batch related changes.
- Label honestly (`epic` is never-claim; `stage/045-needs-decision`
  parks for a maintainer ruling) and don't strip Hive's `stage/*`,
  `agent/*`, or `hive/*` labels.
- Security-sensitive work (auth, crypto, canonicalisation,
  account-recovery, sec-check findings) stays human-gated: shape the
  issue, flag the risk, and stop.
