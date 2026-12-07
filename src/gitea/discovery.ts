import { execFile } from 'child_process';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { RepoRef } from './models';
import { getHostFromBaseUrl } from '../config/settings';
import { logDebug, logInfo, logWarn } from '../util/logging';

const execFileAsync = promisify(execFile);

// Remote hosts already reported as not matching, so the hint is logged once per host
// instead of on every refresh.
const reportedUnmatchedHosts = new Set<string>();

export async function discoverWorkspaceRepos(
  baseUrl: string,
  workspaceFolders: readonly vscode.WorkspaceFolder[],
  remoteHosts: readonly unknown[] = []
): Promise<RepoRef[]> {
  const host = getHostFromBaseUrl(baseUrl);
  if (!host || !workspaceFolders.length) {
    return [];
  }
  const matchHosts = [host, ...normalizeRemoteHosts(remoteHosts)];
  const repos: RepoRef[] = [];
  for (const folder of workspaceFolders) {
    try {
      const insideGit = await isInsideGitRepo(folder.uri.fsPath);
      if (!insideGit) {
        continue;
      }
      const remotes = await getGitRemotes(folder.uri.fsPath);
      for (const remote of remotes) {
        const parsed = parseRemote(remote);
        if (!parsed) {
          continue;
        }
        if (!matchHosts.some((target) => hostsMatch(parsed.host, target))) {
          reportUnmatchedHost(parsed.host, host);
          continue;
        }
        const existing = repos.find((r) => r.owner === parsed.owner && r.name === parsed.name);
        if (!existing) {
          repos.push({
            host,
            owner: parsed.owner,
            name: parsed.name,
            htmlUrl: `${baseUrl.replace(/\/+$/, '')}/${parsed.owner}/${parsed.name}`
          });
        }
      }
    } catch (err) {
      logWarn(`Failed to inspect workspace folder ${folder.uri.fsPath}: ${String(err)}`);
    }
  }
  return repos;
}

function reportUnmatchedHost(remoteHost: string, baseHost: string): void {
  const key = remoteHost.toLowerCase();
  if (reportedUnmatchedHosts.has(key)) {
    return;
  }
  reportedUnmatchedHosts.add(key);
  logInfo(
    `Ignoring git remote host ${remoteHost}: it does not match the baseUrl host ${baseHost}. ` +
      `If it belongs to the same Gitea instance, add it to giteaActions.discovery.remoteHosts.`
  );
}

async function isInsideGitRepo(path: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: path
    });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function getGitRemotes(path: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', '-v'], { cwd: path });
    return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch (error) {
    logWarn(`Failed to read git remotes in ${path}: ${String(error)}`);
    return [];
  }
}

// Exported for testing
export function parseRemote(remoteLine: string): { host: string; owner: string; name: string } | undefined {
  // Examples:
  // origin  https://host/owner/repo.git (fetch)
  // origin  ssh://git@host:2222/owner/repo.git (push)
  // origin  git@host:owner/repo.git (fetch)
  const parts = remoteLine.split(/\s+/);
  const url = parts[1];
  if (!url) {
    return undefined;
  }

  // HTTPS or SSH with protocol
  const protocolMatch = url.match(/^(https?:\/\/|ssh:\/\/)([^/]+)\/(.+?)(\.git)?$/);
  if (protocolMatch) {
    let hostPart = protocolMatch[2];
    // SSH URLs have user@host:port — normalize to host:port for consistent RepoRef.host
    if (hostPart.includes('@')) {
      hostPart = hostPart.replace(/^[^@]+@/, '');
    }
    const pathPart = protocolMatch[3];
    const [owner, name] = pathPart.replace(/\.git$/, '').split('/');
    if (owner && name) {
      return { host: hostPart, owner, name };
    }
  }

  // SCP-like git@host:owner/repo.git
  const scpMatch = url.match(/^.+@([^:]+):(.+?)(\.git)?$/);
  if (scpMatch) {
    const hostPart = scpMatch[1];
    const pathPart = scpMatch[2];
    const [owner, name] = pathPart.replace(/\.git$/, '').split('/');
    if (owner && name) {
      return { host: hostPart, owner, name };
    }
  }

  logDebug(`Could not parse remote: ${remoteLine}`);
  return undefined;
}

// Exported for testing
export function hostsMatch(candidate: string, target: string): boolean {
  if (!candidate || !target) {
    return false;
  }
  // Normalize SSH-style "user@host" or "user@host:port" to host/host:port for comparison.
  // Hostnames are case-insensitive; URL.host is already lowercase, remotes may not be.
  const normalizedCandidate = (candidate.includes('@')
    ? candidate.replace(/^[^@]+@/, '')
    : candidate).toLowerCase();
  const normalizedTarget = target.toLowerCase();
  if (normalizedCandidate === normalizedTarget) {
    return true;
  }
  const candidateNoPort = normalizedCandidate.split(':')[0];
  const targetNoPort = normalizedTarget.split(':')[0];
  return candidateNoPort === targetNoPort;
}

// Exported for testing
// Accepts entries like "git.example.com", "git@git.example.com" or "ssh://git@git.example.com:2222"
// and returns lowercase hostnames. Ports are dropped: hostsMatch ignores them anyway, because
// SSH remotes rarely use the web UI's port.
export function normalizeRemoteHosts(remoteHosts: readonly unknown[]): string[] {
  if (!Array.isArray(remoteHosts)) {
    return [];
  }
  return remoteHosts
    .map((entry) => (typeof entry === 'string' ? entry.trim().toLowerCase() : ''))
    .map((entry) => entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''))
    .map((entry) => entry.replace(/^[^@/]+@/, ''))
    .map((entry) => entry.replace(/\/.*$/, ''))
    .map((entry) => entry.replace(/:\d+$/, ''))
    .filter(Boolean);
}
