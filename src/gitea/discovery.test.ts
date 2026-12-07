import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type * as vscode from 'vscode';
import { parseRemote, hostsMatch, normalizeRemoteHosts, discoverWorkspaceRepos } from './discovery';
import { logInfo } from '../util/logging';

vi.mock('../util/logging', () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn()
}));

describe('parseRemote', () => {
  describe('HTTPS URLs', () => {
    it('parses standard HTTPS URL', () => {
      const result = parseRemote('origin\thttps://github.com/owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });

    it('parses HTTPS URL without .git suffix', () => {
      const result = parseRemote('origin\thttps://github.com/owner/repo (fetch)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });

    it('parses HTTPS URL with port', () => {
      const result = parseRemote('origin\thttps://gitea.example.com:3000/owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'gitea.example.com:3000', owner: 'owner', name: 'repo' });
    });

    it('handles HTTP URLs', () => {
      const result = parseRemote('origin\thttp://localhost:3000/owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'localhost:3000', owner: 'owner', name: 'repo' });
    });
  });

  describe('SSH URLs', () => {
    it('parses SSH protocol URL', () => {
      const result = parseRemote('origin\tssh://git@github.com/owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });

    it('parses SSH URL with port', () => {
      const result = parseRemote('origin\tssh://git@gitea.example.com:2222/owner/repo.git (push)');
      expect(result).toEqual({ host: 'gitea.example.com:2222', owner: 'owner', name: 'repo' });
    });

    it('parses SSH URL for localhost and matches baseUrl host', () => {
      const result = parseRemote('origin\tssh://git@localhost:22/user1/demo.git (fetch)');
      expect(result).toEqual({ host: 'localhost:22', owner: 'user1', name: 'demo' });
      expect(hostsMatch(result!.host, 'localhost:3000')).toBe(true);
    });
  });

  describe('SCP-style URLs', () => {
    it('parses SCP-style git URL', () => {
      const result = parseRemote('origin\tgit@github.com:owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });

    it('parses SCP-style URL without .git suffix', () => {
      const result = parseRemote('origin\tgit@github.com:owner/repo (push)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });

    it('parses SCP-style URL with custom user', () => {
      const result = parseRemote('origin\tcustom@gitea.example.com:owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'gitea.example.com', owner: 'owner', name: 'repo' });
    });
  });

  describe('Edge cases', () => {
    it('returns undefined for empty line', () => {
      expect(parseRemote('')).toBeUndefined();
    });

    it('returns undefined for line without URL', () => {
      expect(parseRemote('origin')).toBeUndefined();
    });

    it('returns undefined for invalid URL format', () => {
      expect(parseRemote('origin\tinvalid-url (fetch)')).toBeUndefined();
    });

    it('handles tab-separated fields', () => {
      const result = parseRemote('origin\thttps://github.com/owner/repo.git\t(fetch)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });

    it('handles space-separated fields', () => {
      const result = parseRemote('origin  https://github.com/owner/repo.git (fetch)');
      expect(result).toEqual({ host: 'github.com', owner: 'owner', name: 'repo' });
    });
  });
});

describe('hostsMatch', () => {
  it('returns true for exact match', () => {
    expect(hostsMatch('github.com', 'github.com')).toBe(true);
  });

  it('returns true when hosts match ignoring port', () => {
    expect(hostsMatch('github.com', 'github.com:443')).toBe(true);
    expect(hostsMatch('github.com:443', 'github.com')).toBe(true);
  });

  it('returns true for both with same port', () => {
    expect(hostsMatch('github.com:443', 'github.com:443')).toBe(true);
  });

  it('returns true for different ports but same host', () => {
    expect(hostsMatch('example.com:3000', 'example.com:8080')).toBe(true);
  });

  it('returns false for different hosts', () => {
    expect(hostsMatch('github.com', 'gitlab.com')).toBe(false);
  });

  it('returns false for empty candidate', () => {
    expect(hostsMatch('', 'github.com')).toBe(false);
  });

  it('returns false for empty target', () => {
    expect(hostsMatch('github.com', '')).toBe(false);
  });

  it('compares hosts case-insensitively', () => {
    expect(hostsMatch('Gitea.Example.com:2222', 'gitea.example.com')).toBe(true);
  });

  it('returns false for both empty', () => {
    expect(hostsMatch('', '')).toBe(false);
  });

  it('handles localhost correctly', () => {
    expect(hostsMatch('localhost:3000', 'localhost')).toBe(true);
    expect(hostsMatch('localhost', 'localhost:8080')).toBe(true);
  });

  it('handles IP addresses', () => {
    expect(hostsMatch('192.168.1.1:3000', '192.168.1.1')).toBe(true);
    expect(hostsMatch('192.168.1.1', '192.168.1.2')).toBe(false);
  });

  it('compares complete IPv6 addresses while ignoring ports', () => {
    expect(hostsMatch('[2001:db8::2]:2222', '[2001:db8::1]')).toBe(false);
    expect(hostsMatch('git@[2001:0DB8::2]:2222', '[2001:db8::2]:3000')).toBe(true);
  });

  it('matches SSH-style user@host to baseUrl host', () => {
    expect(hostsMatch('git@localhost:22', 'localhost:3000')).toBe(true);
    expect(hostsMatch('git@github.com', 'github.com')).toBe(true);
    expect(hostsMatch('git@gitea.example.com:2222', 'gitea.example.com:3000')).toBe(true);
  });
});

describe('normalizeRemoteHosts', () => {
  it('keeps bare hosts and drops ports', () => {
    expect(normalizeRemoteHosts(['git.example.com', 'git.example.com:2222'])).toEqual([
      'git.example.com',
      'git.example.com'
    ]);
  });

  it('strips scheme, user and path', () => {
    expect(normalizeRemoteHosts(['ssh://git@git.example.com:2222', 'git@git.example.com', 'https://git.example.com/owner'])).toEqual([
      'git.example.com',
      'git.example.com',
      'git.example.com'
    ]);
  });

  it('lowercases entries', () => {
    expect(normalizeRemoteHosts(['Git.Example.COM'])).toEqual(['git.example.com']);
  });

  it('drops empty and non-string entries', () => {
    expect(normalizeRemoteHosts(['', '   ', 42, null])).toEqual([]);
  });

  it('returns an empty list for a non-array value', () => {
    expect(normalizeRemoteHosts('git.example.com' as unknown as string[])).toEqual([]);
    expect(normalizeRemoteHosts(null as unknown as string[])).toEqual([]);
  });
});

describe('discoverWorkspaceRepos', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gitea-discovery-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', 'ssh://git@git.example.com:2222/owner/repo.git'], { cwd: dir });
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const folders = () => [{ uri: { fsPath: dir }, name: 'repo', index: 0 }] as unknown as vscode.WorkspaceFolder[];

  beforeEach(() => {
    vi.mocked(logInfo).mockClear();
  });

  it('ignores remotes on a different host by default and logs a hint once', async () => {
    expect(await discoverWorkspaceRepos('https://gitea.example.com', folders())).toEqual([]);
    expect(await discoverWorkspaceRepos('https://gitea.example.com', folders())).toEqual([]);
    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logInfo).mock.calls[0][0]).toContain('giteaActions.discovery.remoteHosts');
  });

  it('matches remoteHosts case-insensitively', async () => {
    const repos = await discoverWorkspaceRepos('https://gitea.example.com', folders(), ['Git.Example.com']);
    expect(repos.map((r) => `${r.owner}/${r.name}`)).toEqual(['owner/repo']);
  });

  it('matches remotes on a host listed in remoteHosts and uses the baseUrl for links', async () => {
    const repos = await discoverWorkspaceRepos('https://gitea.example.com/', folders(), ['git.example.com']);
    expect(repos).toEqual([
      {
        host: 'gitea.example.com',
        owner: 'owner',
        name: 'repo',
        htmlUrl: 'https://gitea.example.com/owner/repo'
      }
    ]);
  });

  it('discovers an IPv6 remote only when its address is listed', async () => {
    execFileSync('git', ['remote', 'add', 'ipv6', 'ssh://git@[2001:db8::2]:2222/owner/ipv6.git'], { cwd: dir });
    try {
      const baseUrl = 'https://gitea.example.com';
      expect(await discoverWorkspaceRepos(baseUrl, folders(), ['[2001:db8::1]'])).toEqual([]);
      expect(await discoverWorkspaceRepos(baseUrl, folders(), ['[2001:db8::2]'])).toEqual([
        { host: 'gitea.example.com', owner: 'owner', name: 'ipv6', htmlUrl: `${baseUrl}/owner/ipv6` }
      ]);
    } finally {
      execFileSync('git', ['remote', 'remove', 'ipv6'], { cwd: dir });
    }
  });
});
