# Maintenance & Quality

How this repository stays current, healthy, and low-effort to run. It covers dependency policy, quality gates, alert triage, and the dated items that need a human. For the security controls themselves, see [`REPO_SECURITY.md`](REPO_SECURITY.md).

Principles:

- **Automate the routine, review the risky.** Patches flow; majors and anything that ships get a human.
- **Fix the cause, not the warning.** Don't silence a deprecation, scanner finding, or failing check unless it's a documented false positive.
- **Every exception has a reason and an end date.** Ignores, dismissals, and holds are written down where they're configured.
- **Low maintenance is a feature.** No tooling whose upkeep costs more than it saves.

## Dependencies

**What we depend on:** four runtime packages in the extension (`browser-geo-tz`, `tr46`, `urlpattern-polyfill`, `webextension-polyfill`). Everything else is build, lint, and test tooling. `cdk/` is a separate project with its own lockfile. It also bundles the APNs relay Lambda, whose one runtime dependency is `@apple/app-store-server-library` (exact pin); `esbuild` is exact-pinned for bundling, and `@aws-sdk/client-secrets-manager` is dev-only because the Lambda runtime provides it.

**Version pinning:** exact pins for anything whose output we ship or test against (`vite`, `vitest`, `esbuild`, `jsdom`, `@playwright/test`, `@axe-core/playwright`, runtime packages, `geo-tz`). `@playwright/test` is pinned because it brings the Chromium build the E2E findings checks compare against, and `@axe-core/playwright` because its axe-core version decides what the accessibility check reports; caret ranges for low-risk tooling. Lockfiles are always committed, and CI installs with `npm ci`.

**Integrity:** CI runs `npm audit signatures` to verify registry signatures and provenance for every installed package. `overrides` in `package.json` force patched transitive versions when upstream hasn't caught up; each one should go once its parent package ships the fix.

**Node:** `engines.node` is `>=24.15.0` in both projects, `.nvmrc` pins it, and CI uses Node 24. `@types/node` tracks the runtime major, not the latest Node.

## Dependabot

Configured in [`.github/dependabot.yml`](../.github/dependabot.yml). Version updates run **weekly (Monday)** with a **7-day cooldown**, so a new release must age a week before Dependabot proposes it. Malicious npm publishes are usually caught within hours. Security updates ignore both the schedule and the cooldown, and arrive as soon as an advisory lands.

Three blocks, so a failure in one project never blocks another: `github-actions`, `npm /`, and `npm /cdk`. Group rules are **first match wins**, in this order:

| Group                   | Contents                                                    | Update types      | Why                                                                     |
| ----------------------- | ----------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------- |
| `vitest`                | `vitest`, `@vitest/*`, `vite` (root)                        | all, incl. majors | Lockstep: these must move together or `npm ci` fails on a peer conflict |
| `eslint`                | `eslint`, `@eslint/*`, `eslint-*`, `typescript-eslint`      | all, incl. majors | Lockstep                                                                |
| `aws-cdk` (cdk)         | `aws-cdk`, `aws-cdk-lib`, `constructs`                      | minor, patch      | The CLI must understand what the library emits; majors are migrations   |
| `runtime` (root)        | production deps                                             | minor, patch      | Ships to users, so it's always its own reviewed PR                      |
| `dev-patch` (root)      | dev deps, except `@playwright/test`, `@axe-core/playwright` | patch             | The only group that auto-merges                                         |
| `dev-minor` (root)      | dev deps, except `esbuild` and `prettier`                   | minor             | Reviewed by hand                                                        |
| `dev-minor-patch` (cdk) | dev deps, except `prettier`                                 | minor, patch      | Not auto-merged (CDK CI isn't a required check)                         |

Dependabot doesn't always honour that order: #307 (2026-12-19) carried `eslint` and `typescript-eslint` in `dev-minor`, and #287 bumped `vitest` without `@vitest/coverage-v8`. When a lockstep family arrives split, move the rest of it by hand on your own branch.

Anything unmatched (a major outside a lockstep family, `esbuild` minors, `prettier` minors, `@playwright/test` and `@axe-core/playwright` patches) gets its own PR. A Playwright patch can ship a new Chromium build that changes a native shape the E2E findings compare against, and an `@axe-core/playwright` patch can bring axe-core rule changes that fail `a11y.spec.ts`; E2E (Chromium) isn't a required check, so those patches are reviewed rather than auto-merged. `esbuild` is 0.x, so its minors are breaking. `prettier` minors reformat code and need a `npm run format` commit.

**Ignores, and when to lift them:**

| Ignore                      | Reason                                                                               | Lift when                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `geo-tz` (cdk), all updates | Cross-repo contract with `src/shared/geo-tz-data.json`, and synth refuses a mismatch | Never automatically; bump deliberately per [`TIMEZONE_GEO_DATA.md`](TIMEZONE_GEO_DATA.md) |
| `@types/node` majors        | Types must match the Node 24 runtime                                                 | When `engines`, `.nvmrc`, and CI move to the next Node major                              |
| `typescript` `>=6.1.0`      | `typescript-eslint`'s peer range is `<6.1.0`                                         | When `typescript-eslint` widens its range; raise the bound                                |

### Auto-merge policy

`dependabot-auto-merge.yml` enables auto-merge only for root devDependency **patch** updates: the `dev-patch` group, or an ungrouped `direct:development` patch other than `@playwright/test` and `@axe-core/playwright`. Those two are excluded from `dev-patch`, so their patches arrive ungrouped, and the workflow names them so it doesn't merge them by that route (until 2026-12-04 it did, for `@playwright/test`). It checks the PR author, not `github.actor`, which is spoofable. Auto-merge never bypasses the rules: every required check, the code-scanning gate, and signed commits still apply. Everything else needs a human: runtime deps, minors, majors, Actions bumps, and anything in `cdk/`.

The merge is turned on with a token from the **GeoSpoof Auto-merge** GitHub App, not `GITHUB_TOKEN`. GitHub starts no workflows for anything `GITHUB_TOKEN` causes, including the merge itself, so a merge made that way reached `main` with no CI run, and `geospoof-ios` refuses to build an extension commit without a passing `Build & Test`. The App is installed on this repo only, with Contents and Pull requests write; it must never be added as a ruleset bypass actor. Its Client ID is the repository variable `AUTOMERGE_APP_CLIENT_ID`, and its private key is the **Dependabot** secret `AUTOMERGE_APP_PRIVATE_KEY` (a Dependabot-started run cannot read Actions secrets). To rotate the key, generate a new one on the App's settings page, store it with `gh secret set AUTOMERGE_APP_PRIVATE_KEY --app dependabot --repo GeoSpoof/geospoof < key.pem`, delete the file, then delete the old key on the App's page.

### Handling a Dependabot PR

1. **Green, and a patch or minor:** read the changelog, merge.
2. **A major:** read the migration notes. If CI is red, fix the cause on the PR branch. For example, TypeScript 6 deprecated `baseUrl`; the fix was removing it, not adding `ignoreDeprecations`, which only defers the break.
3. **Several PRs at once:** strict up-to-date checks mean each merge makes the rest "behind". Merge one, update the next branch, wait for green, repeat.

## Quality gates

Required on every PR into `main`: `Build & Test` (type-check, ESLint, Prettier check, production build, `web-ext lint`, the full Vitest suite, `npm audit signatures`) and `Dependency review`, plus the CodeQL code-scanning gate. `CDK lint, test, synth` runs whenever `cdk/` changes. Run the same gate locally with `npm run validate`. `E2E (Chromium)` runs the real-browser suite ([below](#real-browser-tests)); it isn't a required check yet.

**Tests:** around 2,000 unit and property tests. Coverage thresholds live in `vitest.config.ts`. Behavior changes and bug fixes come with a test that fails without the fix; the Math.random isolation test is the model.

### Real-browser tests

The Vitest suite runs in jsdom, which isn't a browser engine: brand checks, `Function.prototype.toString`, iframes, workers, `Intl`/`Date`/Temporal and `getTimezoneOffset` behave differently in V8. `tests/e2e` covers those in a real browser with [Playwright](https://playwright.dev/docs/chrome-extensions):

```bash
npx playwright install chromium   # once per machine, or after a @playwright/test bump
npm run test:e2e                  # builds dist/ for Chromium, then runs the suite
```

It leaves the Chromium build in `dist/`, which `npm run lint:ext` (part of `validate`) rejects as a Firefox package, so run `npm run build:prod` before `validate`.

- **What it runs.** The built Chromium extension in Playwright's Chromium, in a persistent context (the only way Playwright loads extensions), with the browser's real zone pinned to `America/Los_Angeles` by `TZ`. The setup stores a Tokyo location the way the popup does once a search resolves, then turns on Location Protection and WebRTC Protection by clicking the popup's toggles. The pages come from two servers on `127.0.0.1` with different ports, so one can embed a genuinely cross-origin iframe; any other request from a page is aborted. The extension's own service worker isn't routed; storing the location instead of searching for one keeps it off the geocoder and the geo-tz CDN.
- **`spoof.spec.ts`** checks that geolocation, Permissions, `Date`, `Intl.DateTimeFormat`, `getTimezoneOffset`, Temporal and WebRTC agree with the spoof in the top window, same- and cross-origin iframes and inline workers, and that turning protection off restores the real zone.
- **`a11y.spec.ts`** runs [axe-core](https://github.com/dequelabs/axe-core) (through `@axe-core/playwright`) on the popup's Main view in light and dark, and requires 0 violations of the WCAG 2.x A/AA rules, `color-contrast` included. It also walks the keyboard path the audit found broken: Tab reaches the search results and a focused toggle (WebRTC Protection) draws a ring on its track, which one CSS rule gives every toggle, and the mode pair and the Sync with VPN ⓘ report their state. First-run onboarding, the review prompt and the favorites ⋯ menu get the same axe check in both themes, plus their keyboard paths: Escape closes each dialog, focus returns to the review prompt's footer button, and a favorite can be renamed and deleted with the keyboard alone. Search results come from a Nominatim-shaped answer: the spec replaces `fetch` in the extension's service worker for Nominatim requests, so no geocoder is called.
- **`detection.spec.ts`** runs the reads a fingerprinting script does (`probes.ts`) with the extension and in a plain Chromium of the same build, and requires the results to match. Comparing against the engine rather than hand-written expectations keeps a Chromium update from causing false failures.
- **Expected failures.** A check that fails because of a documented [Known Limitation](API.md#known-limitations) is marked `test.fail()` with an annotation naming it, so it stays in the suite and turns red when the limitation goes away. Differences that aren't documented limitations are findings, listed in `tests/e2e/findings.ts`; their checks assert the difference is still there, so a fix fails the suite until its entry is removed.
- **CI.** The `E2E (Chromium)` job in `ci.yml` runs it on `ubuntu-24.04` and uploads the HTML report and traces as the `playwright-report` artifact. To read a failure locally, `npx playwright show-trace test-results/<test>/trace.zip`.
- **Firefox isn't covered.** Playwright can't load Firefox extensions. The route would be `web-ext run` or Selenium with geckodriver, which can install a temporary add-on; that hasn't been built.

### Popup accessibility

The popup (`assets/popup.html`, `assets/popup.css`, `src/popup/`) targets WCAG 2.2 AA on Chrome and Firefox, and Apple's Sufficient Contrast label for the app's Safari extension.

- **Colours are tokens, and the contrast is tested.** `tests/unit/popup/theme-tokens.test.ts` computes the WCAG ratio of each role token on the surfaces it sits on, in light and dark: brand text and secondary text 4.5:1, white on brand fills 4.5:1, focus rings, field edges, the toggle track and the favorite star 3:1. A new colour goes in the token blocks with its ratio in a comment, and the test gains a line for it.
- **Two greens.** `--brand` (`#4caf50`) is the logo green. Components never use it directly (the test fails if they do). `--brand-strong` (`#2e7d32`) fills everything under white text in both themes and is the light theme's text and focus-ring green; dark mode keeps `#4caf50` for text and rings, where it measures 5.10:1. The iOS app made a different call: it keeps `#4CAF50` by default and switches to `#1B5E20` only under Increase Contrast (`geospoof-ios` #145), which Apple's criteria accept. The extension can't do that, because WCAG has no Increase Contrast exception and Chrome and Firefox users get the defaults. The two greens differing is accepted for now (decided 2026-12-04).
- **Dialogs are native `<dialog>` elements opened with `showModal()`** (onboarding, the review prompt). The browser makes the page inert, keeps focus inside, closes them on Escape and returns focus to the control that opened them, so they carry no `role="dialog"`, `aria-modal`, focus trap or Escape handler. The review prompt also closes on a backdrop click: `closedby="any"` where the browser has it, and a pointer-position check in `index.ts` where it doesn't (Safari, Firefox before 141).
- **Favorite chips** are a button (sets the location) and a ⋯ menu button inside each list item, both Tab stops. The ⋯ menu is `role="menu"` with Rename and Delete; opening it moves focus to an item, arrows, Home and End move between them, and Escape returns to ⋯. Every change rebuilds the chip row, so `favorites.ts` puts focus back on the same chip (after a delete, the next one).
- **Forced colors.** `@media (forced-colors: active)` sets `--focus-ring` to `Highlight` and draws the toggles in system colours, since a toggle's state otherwise lives only in its background.

**Pre-commit:** husky + lint-staged run ESLint and Prettier on staged files. Commits must be signed (see [REPO_SECURITY](REPO_SECURITY.md#commit-signing)).

**Docs are part of the change.** When behavior changes, update the relevant `/docs` page in the same PR.

## Alert triage

| Source           | Where                    | Default action                                                                                                                                                                                         |
| ---------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dependabot alert | Security → Dependabot    | Merge the security PR. With no fix available: assess reachability, add an `overrides` entry if a patched transitive exists, else dismiss with a reason and add it to `osv-scanner.toml` with an expiry |
| CodeQL           | Security → Code scanning | Fix shipped code. A genuine false positive gets a dismissal with a written reason. Never hand-wave it: the original "insecure randomness" alert was real for an anti-fingerprinting override           |
| zizmor           | Code scanning            | Fix the workflow. Findings mean a real CI weakness                                                                                                                                                     |
| Scorecard        | Code scanning / badge    | Fix if it's substance. Solo-maintainer ceilings stay dismissed with a reason ([REPO_SECURITY](REPO_SECURITY.md#scorecard-whats-maxed-and-the-honest-ceilings))                                         |

`osv-scanner.toml` is the record of reviewed, accepted advisories. Scorecard's Vulnerabilities check and OSV-Scanner both read it. Every entry needs a `reason` and an `ignoreUntil`. OSV-Scanner reads only the file next to each lockfile, so `cdk/` has its own `cdk/osv-scanner.toml`.

## Dated items

Things that won't happen on their own. Check this list when you cut a release.

| When                                          | Item                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **2027-01-15**                                | `cdk/osv-scanner.toml` minimatch entry (GHSA-3924-r96c-gp9w) expires. Drop it once aws-cdk-lib bundles minimatch 11.0.10 or later, otherwise extend it with a fresh review                                                                                                                                                                    |
| **2027-02-19**                                | Root `osv-scanner.toml` entries expire: css-what (GHSA-4x64-245j-54h4), domutils (six advisories) and parse5 (GHSA-wp8c-jm64-5g84) via addons-linter's cheerio, and minimatch (GHSA-c859-jr93-m5j4, GHSA-g3hv-75wg-m249) via web-ext's multimatch. Drop each once its parent accepts the fixed major, otherwise extend it with a fresh review |
| **Oct–Nov 2026**                              | `ubuntu-latest` moves to 26.04. We're pinned to `ubuntu-24.04`, so nothing breaks, but plan the move: bump every `runs-on` (Dependabot doesn't touch runner labels), then run CI, a release dry run, and the CDN preflight                                                                                                                    |
| When typescript-eslint supports TS ≥ 6.1      | Raise the `typescript` ignore bound in `dependabot.yml`                                                                                                                                                                                                                                                                                       |
| Next Node major (Node 24 LTS ends April 2028) | Bump `engines`, `.nvmrc`, and CI together, then lift the `@types/node` major ignore for one PR                                                                                                                                                                                                                                                |
| When `geo-tz` publishes new data              | A coordinated two-repo bump per [`TIMEZONE_GEO_DATA.md`](TIMEZONE_GEO_DATA.md)                                                                                                                                                                                                                                                                |
| When a co-maintainer joins                    | Require 1 approval, enable last-push approval, and un-dismiss the Code-Review and Branch-Protection Scorecard alerts                                                                                                                                                                                                                          |

## Releasing

The procedure, from the version-bump PR to the Chrome Web Store CRX upload, is in [CONTRIBUTING, Release Pipeline](../.github/CONTRIBUTING.md#release-pipeline). After each release, watch the run to the end, add the **Highlights** paragraph to the release notes ([CONTRIBUTING, Release notes](../.github/CONTRIBUTING.md#release-notes-add-a-highlights-paragraph)), check that the CDN manifest matches, verify an asset's attestation, and smoke-test the XPI and the Chrome build on geospoof.com/test.
