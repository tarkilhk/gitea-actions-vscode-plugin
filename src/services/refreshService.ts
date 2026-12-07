import * as vscode from 'vscode';
import { GiteaApi } from '../gitea/api';
import { GiteaClient } from '../gitea/client';
import { GiteaInternalApi } from '../gitea/internalApi';
import { RepoRef, RunRef, WorkflowRun, Job, Step, toRunRef } from '../gitea/models';
import { ExtensionSettings, getSettings } from '../config/settings';
import { getToken } from '../config/secrets';
import { discoverWorkspaceRepos } from '../gitea/discovery';
import { ActionsTreeProvider } from '../views/actionsTreeProvider';
import { SettingsTreeProvider } from '../views/settingsTreeProvider';
import { RunNode } from '../views/nodes';
import { getErrorMessage } from '../util/errors';
import { logDebug, logInfo, logWarn } from '../util/logging';
import { JOBS_TIMEOUT_MS, MAX_CONCURRENT_REPOS, MAX_CONCURRENT_JOBS } from '../config/constants';
import { isRunning, updateStatusBar } from './statusBarService';
import { isJobActive } from './logStreamService';
import { supportsPerWorkflowRuns } from '../util/version';
import { shouldUseLegacyStepFallback, jobsMissingOfficialSteps } from '../gitea/jobSteps';
import { workflowIdentity } from '../util/workflow';

export type ConfigError = {
  message: string;
  action: 'configureBaseUrl' | 'setToken';
};

export type ServerVersionCache = {
  value?: string;
};

export type RefreshServiceState = {
  settings: ExtensionSettings;
  cachedToken: string | undefined;
  secretStorage: vscode.SecretStorage;
  workspaceProvider: ActionsTreeProvider;
  workflowsProvider: ActionsTreeProvider;
  settingsProvider: SettingsTreeProvider;
  lastRunsByRepo: Map<string, WorkflowRun[]>;
  workflowNameCache: Map<string, Map<string, string>>;
  inFlightJobFetch: Map<string, Promise<Job[] | undefined>>;
  jobRefreshTimers: Map<string, NodeJS.Timeout>;
  jobStepsCache: Map<string, Step[]>;
  /** Tracks the last known repo keys to detect changes */
  lastRepoKeys?: Set<string>;
  /** Session cache for the Gitea version returned by /api/v1/version. */
  serverVersionCache: ServerVersionCache;
  /** Returns whether the Workflows view currently needs per-workflow history. */
  shouldFetchPerWorkflowRuns?: () => boolean;
};

let refreshInFlight: Promise<boolean> | undefined;

export function resetRefreshCaches(
  state: RefreshServiceState,
  options?: { resetServerVersion?: boolean }
): void {
  for (const timer of state.jobRefreshTimers.values()) {
    clearTimeout(timer);
  }
  state.jobRefreshTimers.clear();
  state.inFlightJobFetch.clear();
  state.jobStepsCache.clear();
  state.workflowNameCache.clear();
  state.workspaceProvider.resetJobCaches();
  state.workflowsProvider.resetJobCaches();
  state.lastRepoKeys = undefined;
  if (options?.resetServerVersion) {
    state.serverVersionCache.value = undefined;
  }
}

export function cancelJobRefreshTimers(state: RefreshServiceState): void {
  for (const timer of state.jobRefreshTimers.values()) {
    clearTimeout(timer);
  }
  state.jobRefreshTimers.clear();
}

/**
 * Gets configuration errors (missing base URL or token).
 */
export async function getConfigErrors(state: RefreshServiceState): Promise<ConfigError[]> {
  const settings = getSettings();
  const hasBaseUrl = !!settings.baseUrl;
  const token = state.cachedToken ?? (await getToken(state.secretStorage));
  const hasToken = !!token;
  
  const errors: ConfigError[] = [];
  if (!hasBaseUrl) {
    errors.push({ message: 'Configure base URL', action: 'configureBaseUrl' });
  }
  if (!hasToken) {
    errors.push({ message: 'Configure token', action: 'setToken' });
  }
  return errors;
}

/**
 * Gets a combined config error message string.
 */
export async function getConfigError(state: RefreshServiceState): Promise<string | undefined> {
  const errors = await getConfigErrors(state);
  if (errors.length === 0) {
    return undefined;
  }
  if (errors.length === 1) {
    return errors[0].message;
  }
  return errors.map(e => e.message).join(' and ');
}

/**
 * Creates a GiteaClient with the current settings.
 * Returns undefined if not configured.
 */
async function createClient(state: RefreshServiceState): Promise<GiteaClient | undefined> {
  const settings = getSettings();
  if (!settings.baseUrl) {
    updateStatusBar('Set giteaActions.baseUrl');
    return undefined;
  }
  const token = state.cachedToken ?? (await getToken(state.secretStorage));
  if (!token) {
    updateStatusBar('Set Gitea token');
    return undefined;
  }
  // Update cached token in state
  state.cachedToken = token;
  return new GiteaClient({
    baseUrl: settings.baseUrl,
    token: token,
    insecureSkipVerify: settings.insecureSkipVerify
  });
}

/**
 * Ensures API client is available, returns undefined if not configured.
 */
export async function ensureApi(state: RefreshServiceState): Promise<GiteaApi | undefined> {
  const client = await createClient(state);
  if (!client) {
    return undefined;
  }
  return new GiteaApi(client);
}

/**
 * Creates an internal API client for undocumented endpoints.
 * Returns undefined if not configured.
 */
export async function ensureInternalApi(state: RefreshServiceState): Promise<GiteaInternalApi | undefined> {
  const client = await createClient(state);
  if (!client) {
    return undefined;
  }
  return new GiteaInternalApi(client);
}

/**
 * Main refresh function - refreshes all data.
 */
export async function refreshAll(state: RefreshServiceState): Promise<boolean> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  const promise = (async () => {
    let result: boolean | undefined;
    try {
      result = await doRefreshAll(state);
      return result;
    } finally {
      refreshInFlight = undefined;
      if (result !== undefined) {
        state.workflowNameCache.clear();
      }
    }
  })();
  refreshInFlight = promise;
  return promise;
}

async function doRefreshAll(state: RefreshServiceState): Promise<boolean> {
  const refreshStarted = Date.now();
  const api = await ensureApi(state);
  if (!api) {
    const configErrors = await getConfigErrors(state);
    state.workspaceProvider.clear();
    state.workflowsProvider.clear();
    if (configErrors.length > 0) {
      state.workspaceProvider.setConfigErrors(configErrors);
      state.workflowsProvider.setConfigErrors(configErrors);
    }
    state.lastRunsByRepo.clear();
    state.lastRepoKeys = undefined;
    updateStatusBar('Gitea: not configured');
    return false;
  }

  // Probe the server version once per session (re-probed when the base URL changes).
  // Gates the per-workflow runs endpoint (Gitea >= 1.27).
  if (state.serverVersionCache.value === undefined) {
    try {
      state.serverVersionCache.value = await api.testConnection();
      logInfo(`Gitea server version: ${state.serverVersionCache.value}`);
    } catch (err) {
      logDebug(`Version probe failed (will retry next refresh): ${String(err)}`);
    }
  }

  const settings = getSettings();
  const repos = await resolveRepos(api, state, settings);
  logInfo(`Refreshing Gitea Actions data (repos=${repos.length}, discovery=${settings.discoveryMode}, maxRuns=${settings.maxRunsPerRepo})`);
  
  // Only call setRepositories when the repo list actually changes
  const newRepoKeys = new Set(repos.map(r => repoKey(r)));
  const reposChanged = hasRepoListChanged(state.lastRepoKeys, newRepoKeys);
  if (reposChanged) {
    state.workspaceProvider.setRepositories(repos);
    state.workflowsProvider.setRepositories(repos);
    state.lastRepoKeys = newRepoKeys;
    logDebug(`Repo list changed, updated tree providers`);
  }
  
  // Update settings view with the first available repo
  state.settingsProvider.setTokenStatus(!!state.cachedToken);
  if (repos.length > 0) {
    const settingsRepo = repos[0];
    state.settingsProvider.setRepository(settingsRepo);
  } else {
    state.settingsProvider.setRepository(undefined);
  }
  let anyRunning = false;

  await runWithLimit(repos, MAX_CONCURRENT_REPOS, async (repo) => {
    // Only set loading state if this is a new repo or repo is in error state
    const key = repoKey(repo);
    const needsLoadingIndicator = !state.lastRepoKeys?.has(key) || 
      state.workspaceProvider.isRepoInErrorState(repo);
    if (needsLoadingIndicator) {
      state.workspaceProvider.setRepoLoading(repo);
      state.workflowsProvider.setRepoLoading(repo);
    }
    try {
      const runStart = Date.now();
      const workflowMap = await refreshWorkflows(api, repo, state);
      // maxRunsPerRepo = fetch window (last N runs, any workflow).
      // maxRunsPerWorkflow = per-workflow load/display cap in both left-bar views
      // (0 disables the cap and the Gitea 1.27+ per-workflow history fetch).
      const runs = await api.listRuns(repo, settings.maxRunsPerRepo);
      const repoWindowRuns = runs.slice(0, settings.maxRunsPerRepo);
      repoWindowRuns.forEach((run) => {
        const workflowId = workflowIdFromPath(run.workflowPath);
        const name = workflowId ? workflowMap?.get(workflowId) : undefined;
        if (name) {
          run.workflowName = name;
        }
      });
      const workspaceRuns =
        settings.maxRunsPerWorkflow > 0
          ? limitRunsPerWorkflow(repoWindowRuns, settings.maxRunsPerWorkflow)
          : repoWindowRuns;
      let workflowsViewRuns = workspaceRuns;
      if (
        settings.maxRunsPerWorkflow > 0 &&
        state.shouldFetchPerWorkflowRuns?.() === true &&
        supportsPerWorkflowRuns(state.serverVersionCache.value) &&
        workflowMap &&
        workflowMap.size > 0
      ) {
        workflowsViewRuns = await fetchPerWorkflowRuns(api, repo, workflowMap, repoWindowRuns, settings);
      }
      state.workspaceProvider.updateRuns(repo, workspaceRuns);
      state.workflowsProvider.updateRuns(repo, workflowsViewRuns);
      state.lastRunsByRepo.set(key, workspaceRuns);
      logInfo(
        `Runs fetched for ${repo.owner}/${repo.name}: window=${repoWindowRuns.length}, displayed=${workspaceRuns.length} in ${Date.now() - runStart}ms`
      );
      const activeRuns = getActiveRunsForRefresh(mergeRuns(workspaceRuns, workflowsViewRuns));
      if (activeRuns.length > 0) {
        anyRunning = true;
      }
      // Only fetch jobs for active runs that are expanded or already loaded
      const runsToPollJobs = activeRuns.filter((run) => shouldPollJobsForRun(state, repo, run.id));
      await runWithLimit(runsToPollJobs, MAX_CONCURRENT_JOBS, async (run) => {
        await fetchJobsForRun(toRunRef(repo, run), state, settings);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.workspaceProvider.setRepoError(repo, message);
      state.workflowsProvider.setRepoError(repo, message);
      logWarn(`Failed to refresh ${repo.owner}/${repo.name}: ${message}`);
    }
  });

  // Retry loading jobs for expanded runs that still need them
  // This handles cases where initial job load failed or user expanded while offline
  const workspaceExpandedNeeding = state.workspaceProvider.getExpandedRunRefsNeedingJobs();
  const workflowsExpandedNeeding = state.workflowsProvider.getExpandedRunRefsNeedingJobs();
  
  // Combine and deduplicate by run key
  const expandedNeedingMap = new Map<string, RunRef>();
  for (const runRef of [...workspaceExpandedNeeding, ...workflowsExpandedNeeding]) {
    const key = `${runRef.repo.owner}/${runRef.repo.name}#${runRef.id}`;
    if (!expandedNeedingMap.has(key)) {
      expandedNeedingMap.set(key, runRef);
    }
  }
  
  if (expandedNeedingMap.size > 0) {
    logDebug(`Retrying job fetch for ${expandedNeedingMap.size} expanded run(s) needing jobs`);
    await runWithLimit(Array.from(expandedNeedingMap.values()), MAX_CONCURRENT_JOBS, async (runRef) => {
      await fetchJobsForRun(runRef, state, settings);
    });
  }

  logInfo(`Refresh cycle completed in ${Date.now() - refreshStarted}ms (active=${anyRunning})`);
  updateStatusBar(undefined, state.lastRunsByRepo);
  return anyRunning;
}

/**
 * Checks if the repo list has changed by comparing key sets.
 */
export function hasRepoListChanged(oldKeys: Set<string> | undefined, newKeys: Set<string>): boolean {
  if (!oldKeys) {
    return true; // First load
  }
  if (oldKeys.size !== newKeys.size) {
    return true;
  }
  for (const key of newKeys) {
    if (!oldKeys.has(key)) {
      return true;
    }
  }
  return false;
}

async function resolveRepos(
  api: GiteaApi,
  state: RefreshServiceState,
  settings: ExtensionSettings
): Promise<RepoRef[]> {
  let baseHost = '';
  try {
    baseHost = new URL(settings.baseUrl).host;
  } catch {
    baseHost = '';
  }

  const folders = vscode.workspace.workspaceFolders ?? [];

  if (settings.discoveryMode === 'workspace') {
    return discoverWorkspaceRepos(settings.baseUrl, folders, settings.discoveryRemoteHosts);
  } else if (settings.discoveryMode === 'allAccessible') {
    try {
      const repos = await api.listAccessibleRepos();
      return repos.map((repo) => ({
        host: baseHost,
        owner: repo.owner,
        name: repo.name,
        htmlUrl: repo.htmlUrl
      }));
    } catch (err) {
      logWarn(`Failed to list accessible repositories: ${String(err)}`);
      return discoverWorkspaceRepos(settings.baseUrl, folders, settings.discoveryRemoteHosts);
    }
  }

  return [];
}

async function refreshWorkflows(
  api: GiteaApi,
  repo: RepoRef,
  state: RefreshServiceState
): Promise<Map<string, string> | undefined> {
  const key = repoKey(repo);
  if (state.workflowNameCache.has(key)) {
    return state.workflowNameCache.get(key);
  }
  try {
    const workflows = await api.listWorkflows(repo);
    const map = new Map<string, string>();
    workflows.forEach((wf) => {
      const id = workflowIdFromPath(wf.id ?? wf.path);
      if (id && wf.name) {
        map.set(id, wf.name);
      }
    });
    state.workflowNameCache.set(key, map);
    return map;
  } catch (err) {
    logWarn(`Failed to fetch workflows for ${repo.owner}/${repo.name}: ${String(err)}`);
    return undefined;
  }
}

/**
 * Fetches per-workflow run history via the Gitea 1.27+ endpoint and merges it
 * with the repo-wide fetch window.
 *
 * Used by the Workflows view so quiet workflows keep history even when a busy
 * sibling dominates the repo-wide window. The merged list is capped at
 * maxRunsPerWorkflow per workflow. Failures for individual workflows are
 * logged and skipped; those workflows fall back to (capped) runs from the
 * repo-wide window.
 */
async function fetchPerWorkflowRuns(
  api: GiteaApi,
  repo: RepoRef,
  workflowMap: Map<string, string>,
  baseRuns: WorkflowRun[],
  settings: ExtensionSettings
): Promise<WorkflowRun[]> {
  const workflowIds = Array.from(workflowMap.keys());
  const perWorkflow: WorkflowRun[] = [];
  const fetchStart = Date.now();
  await runWithLimit(workflowIds, MAX_CONCURRENT_JOBS, async (workflowId) => {
    try {
      const runs = await api.listWorkflowRuns(repo, workflowId, settings.maxRunsPerWorkflow);
      const limited = runs.slice(0, settings.maxRunsPerWorkflow);
      limited.forEach((run) => {
        // Ensure grouping key exists even if the endpoint omits the path
        if (!run.workflowPath) {
          run.workflowPath = workflowId;
        }
        const name = workflowMap.get(workflowIdFromPath(run.workflowPath) ?? workflowId);
        if (name) {
          run.workflowName = name;
        }
      });
      perWorkflow.push(...limited);
    } catch (err) {
      logWarn(`Failed to fetch runs for workflow ${workflowId} in ${repo.owner}/${repo.name}: ${String(err)}`);
    }
  });
  const merged = limitRunsPerWorkflow(mergeRuns(baseRuns, perWorkflow), settings.maxRunsPerWorkflow);
  logDebug(
    `Per-workflow runs for ${repo.owner}/${repo.name}: ${merged.length} total across ${workflowIds.length} workflow(s) in ${Date.now() - fetchStart}ms`
  );
  return merged;
}

/**
 * Merges two run lists, deduplicating by run id (primary wins) and sorting by
 * most recent activity descending.
 * Exported for testing.
 */
export function mergeRuns(primary: WorkflowRun[], extra: WorkflowRun[]): WorkflowRun[] {
  const seen = new Set(primary.map((r) => String(r.id)));
  const merged = [...primary];
  for (const run of extra) {
    const id = String(run.id);
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(run);
    }
  }
  merged.sort((a, b) => {
    const aTime = a.updatedAt ?? a.completedAt ?? a.startedAt ?? a.createdAt ?? '';
    const bTime = b.updatedAt ?? b.completedAt ?? b.startedAt ?? b.createdAt ?? '';
    return bTime.localeCompare(aTime);
  });
  return merged;
}

/**
 * Keeps at most `limit` most-recent runs per workflow (same identity key as the
 * Workflows tree). Runs are assumed already sorted by activity descending.
 * Exported for testing.
 */
export function limitRunsPerWorkflow(runs: WorkflowRun[], limit: number): WorkflowRun[] {
  if (limit <= 0) {
    return runs;
  }
  const kept = new Map<string, number>();
  const result: WorkflowRun[] = [];
  for (const run of runs) {
    const key = workflowIdentity(run);
    const count = kept.get(key) ?? 0;
    if (count >= limit) {
      continue;
    }
    kept.set(key, count + 1);
    result.push(run);
  }
  return result;
}

/** Returns every active run that should keep refreshes and job polling on the active cadence. */
export function getActiveRunsForRefresh(runs: WorkflowRun[]): WorkflowRun[] {
  return runs.filter((run) => isRunning(run.status));
}

/**
 * Fetches jobs for a workflow run.
 *
 * @param runRef - Reference containing repo, run ID, and run number
 * @param state - Refresh service state
 * @param settings - Extension settings
 * @param options - Optional settings:
 *   - refreshOnly: skips loading indicator (for polling refreshes)
 *   - runNode: the actual expanded RunNode instance for proper UI refresh
 */
export async function fetchJobsForRun(
  runRef: RunRef,
  state: RefreshServiceState,
  settings: ExtensionSettings,
  options?: { refreshOnly?: boolean; runNode?: RunNode }
): Promise<Job[] | undefined> {
  const { repo, id: runId } = runRef;
  const key = `${repoKey(repo)}#${runId}`;
  if (state.inFlightJobFetch.has(key)) {
    return state.inFlightJobFetch.get(key);
  }
  const error = await getConfigError(state);
  if (error) {
    state.workspaceProvider.setRunJobsError(repo, runId, error, options?.runNode);
    state.workflowsProvider.setRunJobsError(repo, runId, error, options?.runNode);
    return;
  }
  const api = await ensureApi(state);
  if (!api) {
    return;
  }
  if (!options?.refreshOnly) {
    state.workspaceProvider.setRunJobsLoading(repo, runId, options?.runNode);
    state.workflowsProvider.setRunJobsLoading(repo, runId, options?.runNode);
  }
  const fetchPromise = (async () => {
    try {
      logDebug(`Fetching jobs for ${repo.owner}/${repo.name} run ${runId} (limit=${settings.maxJobsPerRun}, timeout=${JOBS_TIMEOUT_MS}ms)`);
      const start = Date.now();
      // Official API uses database ID
      const jobs = await api.listJobs(repo, runId, { limit: settings.maxJobsPerRun, timeoutMs: JOBS_TIMEOUT_MS });
      let hydrationNote = '';
      if (shouldUseLegacyStepFallback(state.serverVersionCache.value, jobs)) {
        // Pre-1.26: listJobs left steps null. Try GET /actions/jobs/{id}, then the web UI.
        await hydrateJobStepsFromOfficialApi(api, repo, jobs);
        const hydratedCount = await hydrateJobSteps(runRef, jobs, state, { forceRefresh: options?.refreshOnly ?? false });
        hydrationNote = hydratedCount ? ` (legacy steps fetched for ${hydratedCount} job${hydratedCount === 1 ? '' : 's'})` : '';
      } else {
        logDebug(
          `Using official listJobs steps for ${repo.owner}/${repo.name} run ${runId} (Gitea ${state.serverVersionCache.value ?? 'unknown'})`
        );
      }
      const elapsed = Date.now() - start;
      logDebug(`Fetched ${jobs.length} jobs for ${repo.owner}/${repo.name} run ${runId} in ${elapsed}ms${hydrationNote}`);
      state.workspaceProvider.updateJobs(repo, runId, jobs, options?.runNode);
      state.workflowsProvider.updateJobs(repo, runId, jobs, options?.runNode);
      scheduleJobRefresh(runRef, jobs, state, settings);
      return jobs;
    } catch (error) {
      const message = getErrorMessage(error);
      logWarn(`Failed to fetch jobs for ${repo.owner}/${repo.name} run ${runId}: ${message}`);
      state.workspaceProvider.setRunJobsError(repo, runId, message, options?.runNode);
      state.workflowsProvider.setRunJobsError(repo, runId, message, options?.runNode);
    } finally {
      state.inFlightJobFetch.delete(key);
    }
  })();
  state.inFlightJobFetch.set(key, fetchPromise);
  return fetchPromise;
}

/**
 * Tries to fill job steps from GET /actions/jobs/{job_id}.
 *
 * Used only on Gitea versions that leave listJobs `steps` null. 1.26+ already
 * includes steps on the list payload, so fetchJobsForRun skips this.
 */
async function hydrateJobStepsFromOfficialApi(
  api: GiteaApi,
  repo: RepoRef,
  jobs: Job[]
): Promise<void> {
  const needSteps = jobsMissingOfficialSteps(jobs);
  if (!needSteps.length) return;
  await runWithLimit(needSteps, MAX_CONCURRENT_JOBS, async (job) => {
    try {
      const full = await api.getJob(repo, job.id);
      if (full.steps !== undefined) {
        job.steps = full.steps;
        logDebug(`Steps for job ${job.name} (${job.id}) from official getJob: ${full.steps.length}`);
      }
    } catch {
      // Ignore; hydrateJobSteps will try the web UI fallback
    }
  });
}

/**
 * Hydrates job steps using the undocumented Gitea web UI API.
 *
 * Legacy fallback for servers older than 1.26, and only for jobs whose official
 * payload still omitted `steps`. Gitea often 404s this endpoint for private
 * repos when the request uses a PAT.
 */
export async function hydrateJobSteps(
  runRef: RunRef,
  jobs: Job[],
  state: RefreshServiceState,
  options?: { forceRefresh?: boolean }
): Promise<number> {
  if (!shouldUseLegacyStepFallback(state.serverVersionCache.value, jobs)) {
    return 0;
  }
  const { repo } = runRef;
  // Internal (web UI) API only accepts run_number in the URL (e.g. .../actions/runs/24). Db id is not used.
  if (runRef.runNumber == null) {
    logDebug(`Skipping step hydration for ${repo.owner}/${repo.name}: run_number not available`);
    return 0;
  }
  const runNumber = runRef.runNumber;

  // Find jobs that need step hydration (skip jobs with stepsError unless forcing refresh)
  const jobsToHydrate: Array<{ job: Job; jobIndex: number }> = [];
  jobs.forEach((job, index) => {
    const needsHydration = !job.steps || job.steps.length === 0;
    const isActive = isJobActive(job.status);
    const shouldForceRefresh = options?.forceRefresh || isActive;
    // Don't retry if we already have an error (session-gated) unless forcing refresh
    const hasError = !!job.stepsError && !shouldForceRefresh;
    
    if ((needsHydration || shouldForceRefresh) && !hasError) {
      jobsToHydrate.push({ job, jobIndex: index });
    }
  });

  if (!jobsToHydrate.length) {
    return 0;
  }

  // Create internal API client
  const internalApi = await ensureInternalApi(state);
  if (!internalApi) {
    logWarn(`Failed to create internal API client for step hydration`);
    return 0;
  }

  const hydrateStart = Date.now();
  await runWithLimit(jobsToHydrate, MAX_CONCURRENT_JOBS, async ({ job, jobIndex }) => {
    const isActive = isJobActive(job.status);
    // Only use cache if not forcing refresh and job is not active
    // Active jobs need fresh data, and forceRefresh means we want latest status
    const shouldUseCache = !options?.forceRefresh && !isActive;
    const cacheKey = `${repo.owner}/${repo.name}#${runNumber}#${jobIndex}`;
    const cachedSteps = shouldUseCache ? state.jobStepsCache.get(cacheKey) : undefined;

    if (cachedSteps?.length) {
      job.steps = cachedSteps;
      return;
    }
    try {
      logDebug(`Fetching steps via internal API for job ${jobIndex} (${job.name}) in ${repo.owner}/${repo.name} run ${runNumber}`);
      const result = await internalApi.getJobWithSteps(repo, runNumber, jobIndex);
      if (result.steps?.length) {
        job.steps = result.steps;
        state.jobStepsCache.set(cacheKey, result.steps);
        logDebug(`Fetched ${result.steps.length} steps for job ${jobIndex} (${job.name}) in ${repo.owner}/${repo.name} run ${runNumber}`);
      } else {
        logWarn(`Internal API returned no steps for job ${jobIndex} (${job.name}) in ${repo.owner}/${repo.name} run ${runNumber}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isAccessDenied = message.includes('404') || message.includes('401') || message.includes('403');
      if (!job.steps?.length) {
        job.stepsError = 'Steps unavailable: this Gitea server did not return official step details, and the internal web UI endpoint is not accessible with the configured token.';
      }
      if (isAccessDenied) {
        logWarn(`Steps unavailable for job ${jobIndex} (${job.name}) in ${repo.owner}/${repo.name} (Gitea does not expose step details for private repos)`);
      } else {
        logWarn(`Failed to fetch steps via internal API for job ${jobIndex} (${job.name}) in ${repo.owner}/${repo.name} run ${runNumber}: ${message}`);
      }
    }
  });
  logDebug(`Hydrated steps for ${jobsToHydrate.length} job(s) in ${repo.owner}/${repo.name} run ${runNumber} in ${Date.now() - hydrateStart}ms`);
  return jobsToHydrate.length;
}

/**
 * Schedules a delayed refresh for active jobs.
 * 
 * @param runRef - Reference to the workflow run
 * @param jobs - Current jobs for the run
 * @param state - Refresh service state
 * @param settings - Extension settings
 */
export function scheduleJobRefresh(
  runRef: RunRef,
  jobs: Job[],
  state: RefreshServiceState,
  settings: ExtensionSettings
): void {
  const { repo, id: runId } = runRef;
  const key = `${repoKey(repo)}#${runId}`;
  const hasActive = jobs.some((job) => isJobActive(job.status));
  if (!hasActive) {
    const existing = state.jobRefreshTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      state.jobRefreshTimers.delete(key);
    }
    return;
  }
  if (state.jobRefreshTimers.has(key)) {
    return;
  }
  const timer = setTimeout(() => {
    state.jobRefreshTimers.delete(key);
    void fetchJobsForRun(runRef, state, settings, { refreshOnly: true });
  }, settings.jobsIntervalSeconds * 1000);
  state.jobRefreshTimers.set(key, timer);
}

function workflowIdFromPath(path?: string): string | undefined {
  if (!path) {
    return undefined;
  }
  const beforeAt = path.split('@')[0] ?? path;
  const parts = beforeAt.split('/');
  const file = parts[parts.length - 1];
  return file || undefined;
}

export function repoKey(repo: RepoRef): string {
  return `${repo.owner}/${repo.name}`;
}

function shouldPollJobsForRun(state: RefreshServiceState, repo: RepoRef, runId: number | string): boolean {
  return state.workspaceProvider.shouldPollJobs(repo, runId) || state.workflowsProvider.shouldPollJobs(repo, runId);
}

async function runWithLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length || 1) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      if (!item) {
        return;
      }
      await fn(item);
    }
  });
  await Promise.all(workers);
}
