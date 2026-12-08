import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { inspectGitRepoState, executeGitPullHotReload } from '../src/daemon/repo-update-coordinator.mjs';

test('inspectGitRepoState never fetches remotely and executeGitPullHotReload fails closed offline with zero git execs', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-repo-proxy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
  const thoughtFile = path.join(tmpDir, 'obsidian-prism-thought.json');

  const execCalls = [];
  const makeUpd = (env) => ({
    rootDir: tmpDir,
    gitRepoDir: tmpDir,
    _thoughtConfigFile: thoughtFile,
    _env: env,
    _suppressAutoDriftRestart: false,
    getCdp: () => ({ PLUGIN_VERSION: '1.0.9-beta.2', CHANNEL_REGISTRY: [], SYNC_ROOT_FILES: [], SYNC_SUBDIRS: [] }),
    resolveGitRepoDir: () => tmpDir,
    getSessions: () => new Map(),
    invokeRebuildBundle: () => {},
    _execGitFn: async (args, _cwd, _timeout, extraConfigs, envOverride) => {
      execCalls.push({ args, extraConfigs, envOverride });
      return '';
    },
  });

  // 1) custom proxy -> executeGitPullHotReload is disabled offline and performs 0 git executions
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' }), 'utf8');
  const gitStateCustom = {
    isGitRepo: true,
    repoDir: tmpDir,
    repoPath: path.basename(tmpDir),
    branch: 'main',
    commit: 'abc1234',
    dirty: false,
    remoteName: 'origin',
    remoteUrl: 'https://github.com/RMvdesi/obsidian-prism.git',
    hasRemote: true,
    netGitCfg: ['-c', 'protocol.file.allow=never'],
  };
  const pullResCustom = await executeGitPullHotReload(makeUpd({}), gitStateCustom, 'pull');
  assert.equal(pullResCustom.ok, false);
  assert.equal(pullResCustom.updated, false);
  assert.equal(pullResCustom.error, 'git_network_disabled_offline');
  assert.equal(execCalls.length, 0, 'offline pull must never spawn git');

  // 2) proxyMode === 'direct' -> still fails closed offline with 0 git executions
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'direct', customProxyUrl: 'http://127.0.0.1:7890' }), 'utf8');
  const updDirect = makeUpd({ HTTP_PROXY: 'http://127.0.0.1:8888', https_proxy: 'http://127.0.0.1:8888' });
  const pullResDirect = await executeGitPullHotReload(updDirect, gitStateCustom, 'pull');
  assert.equal(pullResDirect.ok, false);
  assert.equal(pullResDirect.error, 'git_network_disabled_offline');
  assert.equal(execCalls.length, 0);

  // 3) inspectGitRepoState({ fetchRemote: true }) runs locally without invoking git fetch
  const st = await inspectGitRepoState({ ...updDirect, resolveGitRepoDir: () => null }, { fetchRemote: true });
  assert.equal(st.isGitRepo, false);
  const stRepo = await inspectGitRepoState(updDirect, { fetchRemote: true });
  assert.equal(stRepo.isGitRepo, true);
  assert.equal(execCalls.some((c) => c.args[0] === 'fetch' || c.args[0] === 'pull'), false, 'inspectGitRepoState must never run git fetch/pull');
});

test('executeGitPullHotReload stays disabled offline even when proxy SSOT and repo-local git proxy config exist', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-repo-proxy-ssot-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const rootDir = path.join(baseDir, 'root');
  const repoDir = path.join(baseDir, 'repo');
  const configDir = path.join(baseDir, 'config');
  for (const dir of [rootDir, repoDir, configDir]) fs.mkdirSync(dir, { recursive: true });

  fs.mkdirSync(path.join(repoDir, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[http "https://github.com/"]\n\tproxy = http://127.0.0.1:9999\n',
    'utf8',
  );

  const proxyFile = path.join(configDir, 'obsidian-prism-proxy.json');
  const thoughtFile = path.join(configDir, 'obsidian-prism-thought.json');
  fs.writeFileSync(proxyFile, JSON.stringify({ version: 1, proxyMode: 'direct', customProxyUrl: '' }), 'utf8');
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' }), 'utf8');

  const execCalls = [];
  const upd = {
    rootDir,
    gitRepoDir: repoDir,
    proxyConfigFile: proxyFile,
    configDir,
    _thoughtConfigFile: thoughtFile,
    _env: { HTTPS_PROXY: 'http://127.0.0.1:8888', http_proxy: 'http://127.0.0.1:8888' },
    _suppressAutoDriftRestart: false,
    getCdp: () => ({ PLUGIN_VERSION: '1.0.9-beta.2', CHANNEL_REGISTRY: [], SYNC_ROOT_FILES: [], SYNC_SUBDIRS: [] }),
    getSessions: () => new Map(),
    invokeRebuildBundle: () => {},
    _execGitFn: async (args, cwd, _timeout, extraConfigs, envOverride) => {
      execCalls.push({ args, cwd, extraConfigs, envOverride });
      return '';
    },
  };
  const gitState = {
    isGitRepo: true,
    repoDir,
    repoPath: path.basename(repoDir),
    branch: 'main',
    commit: 'abc1234',
    dirty: false,
    remoteName: 'origin',
    remoteUrl: 'https://github.com/RMvdesi/obsidian-prism.git',
    hasRemote: true,
    netGitCfg: ['-c', 'protocol.file.allow=never'],
  };

  const result = await executeGitPullHotReload(upd, gitState, 'pull');
  assert.equal(result.ok, false);
  assert.equal(result.updated, false);
  assert.equal(result.error, 'git_network_disabled_offline');
  assert.equal(execCalls.length, 0);
});
