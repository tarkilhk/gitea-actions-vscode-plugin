# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.9.1] - 2026-12-08

### ✨ Added

- `giteaActions.discovery.remoteHosts` lists extra git remote hosts that belong to the configured Gitea instance. Workspace discovery now finds repositories cloned from a separate SSH host (e.g. `git.example.com:2222`) while the API is used through `giteaActions.baseUrl`.
- When a workspace remote is ignored because its host does not match `giteaActions.baseUrl`, the output log says so once and points to `giteaActions.discovery.remoteHosts`.

### 🐛 Fixed

- Git remote hosts are matched against `giteaActions.baseUrl` case-insensitively.
- Repository discovery compares complete IPv6 addresses and ignores their ports.

## [2.9.0] - 2026-10-22

### ✨ Added

- The activity bar icon shows how many workflow runs are queued or running. The count disappears when none are in progress.

## [2.8.0] - 2026-08-21

### ✨ Added

- Extension Host integration tests (`npm run test:integration`) launch a real VS Code, load this extension, and exercise refresh / expand-run / job logs.
- Optional live run of those same tests, plus `node scripts/live-smoke.mjs`, against a real Gitea. Set `GITEA_URL`, `GITEA_TOKEN`, and `GITEA_REPO` in the environment.

### 🐛 Fixed

- Expanding a run no longer fails with "This operation was aborted". Gitea 1.26+ fills in `steps` on `GET .../actions/runs/{run}/jobs`, and on 1.27 that call is often slower than the old 4s cap. The jobs timeout is now 15s. If a request still times out, the tree shows "The request timed out waiting for Gitea." instead of the abort wording.

### 📝 Changed

- On Gitea 1.26+, job steps come from that official `listJobs` payload. The extra `GET .../actions/jobs/{id}` call and the undocumented web UI scrape run only when the server is older than 1.26, or when the version cannot be parsed (treated as old).
- On Gitea 1.26+, step logs are sliced from the official job log (`GET .../actions/jobs/{id}/logs`). Gitea still has no per-step log API. Live job and step streams poll that job log and `listJobs` status. They no longer scrape the web UI or keep a stale "still running" callback from the first fetch.
- Older Gitea is unchanged: missing `steps` still go through `getJob`, then the web UI. Private repos on those versions can still 404 on the UI route when using a PAT.
- **Gitea Actions: Diagnose Steps** now prints whether `listJobs` already included official steps, then still probes the older endpoints.

## [2.7.0] - 2026-07-17

### ✨ Added

- **Per-workflow run history** (Gitea 1.27+): the **Workflows** view now fetches up to `giteaActions.maxRunsPerWorkflow` runs (default `5`) for each workflow via the new `GET /actions/workflows/{workflow_id}/runs` API, so infrequently-run workflows keep their history visible even when a busy workflow dominates the repository's recent runs.
- Clearer split between run limits: `maxRunsPerRepo` is the repository-wide fetch window (last N runs, any workflow); `maxRunsPerWorkflow` caps how many runs per workflow are loaded/displayed in both sidebar views. Set `maxRunsPerWorkflow` to `0` to disable the cap and the per-workflow history fetch.
- The Gitea server version is now probed once per session and used to enable version-gated features; older Gitea versions keep the previous behavior exactly.

### 🐛 Fixed

- Both sidebar views now apply `giteaActions.maxRunsPerWorkflow` as a per-workflow display cap on top of the `maxRunsPerRepo` fetch window, so a busy workflow no longer floods the tree past the configured limit.
- Jobs in the transitional **cancelling** state (introduced in Gitea 1.27 with Gitea Runner 2.0) now display as running and keep polling until cleanup steps finish, instead of showing an unknown status icon and freezing updates.

## [2.6.3] - 2026-06-16

### ✨ Added

- **Workflows** view workflow rows now include a **play** button to dispatch a workflow on the repository default branch (latest commit) via the Gitea Actions `workflow_dispatch` API.
- New command: **Gitea Actions: Dispatch Workflow** (`giteaActions.dispatchWorkflow`), also available from the workflow row inline actions and context menu.

## [2.6.2] - 2026-06-13

### 🐛 Fixed

- Cancelled workflow runs no longer show multi-decade durations (e.g. **494801h**) when Gitea returns a zero `started_at` but valid `created_at`/`updated_at` timestamps; duration now skips epoch values and falls back the same way trigger time does.
- Workflow run timestamp mapping now uses `pickTimestamp` so a zero `started_at` no longer prevents falling back to `run_started_at`, and zero `completed_at` values no longer block valid alternate end timestamps.

## [2.6.1] - 2026-06-12

### 🐛 Fixed

- Workflow run tooltips and durations no longer show **1/1/1970** for in-progress runs when Gitea returns zero `completed_at` timestamps; trigger time now falls back to `started_at` (and `run_started_at`) with epoch/unset values filtered out.

## [2.6.0] - 2026-06-07

### ✨ Added

- Step log viewing now works with newer Gitea Actions APIs by using official job logs and step metadata before falling back to the internal web UI endpoint.
- Added `giteaActions.logging.verbose` to enable verbose diagnostic logging, including API request traces.
- The **Gitea Actions** output channel now records activation, configuration changes, refresh cycles, run fetches, and log-view attempts at info level.

### 🐛 Fixed

- Step log fallback now tries multiple run identifiers (`run_number`, run number from the job URL, then run ID), improving compatibility across private repositories and newer Gitea versions.
- Step log failures now write a warning to the **Gitea Actions** output channel so API/internal fallback failures are visible during debugging.

## [2.5.4] - 2026-05-04

### 📝 Changed

- Status bar summary now reports only **failed workflows** (latest run per workflow), deduplicated by workflow ID.
- Pinned workflow identity now uses workflow ID to avoid stale name-based duplicates across updates.

### ✨ Added

- New command palette action: **Gitea Actions: Clear Pinned Workflows** to clear all pinned items and persisted pin state. This is useful to clear old pinned workflows from previous versions.

### 🐛 Fixed

- Status bar now shows correct singular form: **"1 failed workflow"** instead of "1 failed workflows".
- In multi-repo workspaces, a repo in error state no longer hides all other repos from the tree view. Each repo now displays its own error message inline when expanded.
- **"Loading jobs…"** placeholder no longer appears for runs whose jobs have not been requested yet — the indicator now only shows while a fetch is actively in progress.
- `getParent` for workflow-mode run nodes now returns a correctly populated parent group node (fixes potential "0 runs" description if VS Code renders the parent).

## [2.5.1] - 2026-05-02

### 🐛 Fixed

- Fix changelog (c5c1f8a)

## [2.5.0] - 2026-05-02

### ✨ Added

- **Pin workflows to the status bar** — In the **Workflows** view, open the context menu on a workflow group and choose **Pin to Status Bar**. Each pinned workflow gets its own status bar item beside the main **Gitea: … running, … failed** summary. The icon reflects the **latest run** for that workflow (queued, in progress, success, failure, cancelled, or unknown if no runs yet). Hover the item for repository, workflow name, run number, and status; click it to open that run in the browser when Gitea supplies a URL, or open the Gitea Actions view otherwise. Pins persist across VS Code sessions. Use **Unpin from Status Bar** on pinned workflow groups to remove them.

### 🐛 Fixed

- Resolved ESLint issues in diagnostics and API tests.

### 📝 Changed

- README: VS Marketplace badge styling and a brief **Diagnose Steps** section (command palette + output channel).

## [2.4.0] - 2026-04-30

### ✨ Added

- Address issue #3 (724e5ad)
- Normalize escaped newlines for secrets and variables (4c4e2c1)

### 🐛 Fixed

- update Gitea Actions diagnose steps and status icons (f3ba09b)
- Fix allAccessible discovery to query accessible repos via /repos/search (b9096a9)

### 📝 Changed

- Tighten allAccessible fallback behavior and pagination (b68adca)

## [2.3.12] - 2026-02-10

### ✨ Added

- add diagnose steps action and improve error handling for Gitea Actions (b2b3c96)

## [2.3.11] - 2026-02-03

### ✨ Added

- add new actions for managing secrets and variables in Gitea Actions settings + auto log streaming (fb3cf09)

## [2.3.10] - 2026-02-02

- Re add icons and actions to edit/delete token, secrets, and variables

## [2.3.7] - 2026-02-01

### ✨ Added

- enhance Gitea integration with improved step handling and error reporting (0dc2fda)

## [2.3.6] - 2026-01-23

### ✨ Added

- add new context menu actions for job and run items (eb8ffbe)

## [2.3.5] - 2026-01-23

### ♻️ Changed

- streamline command handling and update context menu actions (91c7d04)

## [2.3.4] - 2026-01-22

### ✨ Added

- update icons and settings messages for improved clarity (0e9f69b)
- enhance Gitea API and internal API with improved header management (42ac7ae)

## [2.3.3] - 2026-01-22

### ✨ Added

- enhance ActionsTreeProvider with improved node management (04473b9)

## [2.3.2] - 2026-01-22

### ✨ Added

- implement refresh logic for expanded runs (521df44)

## [2.3.1] - 2026-01-22

### ✨ Added

- update Gitea Actions configuration options and improve README (1650213)
- add 'Open Settings' command to Gitea Actions (53a9016)

## [2.3.0] - 2026-01-22

### ✨ Added

- add configurable polling intervals for job refresh and log streaming (e6a2db8)

## [2.2.3] - 2026-01-22

### 🐛 Fixed

- reduce idle polling interval and improve job cache management (d43b0ec)

## [2.2.2] - 2026-01-22

### ✨ Added

- enhance job fetching for expanded runs (45e40e3)

## [2.2.1] - 2026-01-22

- Support Antigravity for @jacobleft

## [2.1.7] - 2026-01-22

### ✨ Added

- implement targeted refresh strategy for active runs (bed050c)

## [2.1.6] - 2026-01-22

### ✨ Added

- preserve tree view expansion state across refreshes (b60c1b0)

## [2.1.5] - 2026-01-15

### ✨ Added

- improve run node refresh logic in ActionsTreeProvider (2fea930)

## [2.1.4] - 2026-01-15

- Maintenance release

## [2.1.3] - 2026-01-15

### ✨ Added

- enhance TreeItem IDs for better context and organization (a646d10)

## [2.1.2] - 2026-01-15

### ✨ Added

- enhance job step hydration with force refresh option (a6f20bb)

## [2.1.1] - 2026-01-10

### 📝 Changed

- update README for Gitea Actions extension (5a95749)

## [2.1.0] - 2026-01-10

### ✨ Added

- add step-specific log viewing and enhance log streaming functionality (f8e6db4)

### ♻️ Changed

- remove pinned repository functionality and update discovery mode (00dfffb)

## [2.0.3] - 2026-01-10

- Maintenance release

## [2.0.2] - 2026-01-10

### 🐛 Fixed

- update status icon for queued state and enhance sorting logic (c0cdecd)

## [2.0.1] - 2026-01-10

### ♻️ Changed

- update package.json for extension visibility (e6839a4)

## [2.0.0] - 2026-01-09

### ✨ Added

- - Added a changelog file to document notable changes following the Keep a Changelog format. - Updated package.json and package-lock.json to reflect the new version 1.6.0. - Enhanced dependencies for testing and coverage, including Vitest and related packages. - Removed outdated swagger files and cache utility to streamline the project structure. (dbe88bf)

## [1.6.0] - 2026-01-09

### ✨ Added

- add secrets and variables management to Gitea Actions extension (abf2b64)

## [1.5.0] - 2026-01-09

### ✨ Added

- enhance job and step logging in Gitea Actions extension (15c40b2)

## [1.4.1] - 2026-01-09

- Maintenance release

## [1.4.0] - 2026-01-09

### ✨ Added

- Add Github actions to build / deploy extension to marketplace on release (dbc8f26)

### 📝 Changed

- Remove package-lock.json from .gitignore (9fef59c)

## [1.3.0] - 2026-01-09

- Maintenance release

## [1.2.0] - 2026-01-09

- Maintenance release

## [1.1.0] - 2026-01-08

### ✨ Added

- Update package.json, README.md, and source files for version 1.0.0 release. Introduce new "Runs (Pinned)" view, enhance job fetching with limits, and improve logging. Update settings to include max jobs per run and refine UI elements for better user experience. (9483c16)

### 📝 Changed

- First _real_ commit (857ba0a)
- Initial commit (344af36)
