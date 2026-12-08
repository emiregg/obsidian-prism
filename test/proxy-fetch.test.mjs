// proxy-fetch direct 模式防 OS 穿透与全局 epoch 缓存即时失效单测
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createProxyFetch,
  invalidateAllProxyFetchCaches,
  fetchViaProxy,
  fetchPinnedDirect,
} from '../sidecars/daemon/proxy-fetch.mjs';
import {
  readProxySnapshotSync,
  saveNetworkProxySync,
} from '../src/daemon/network-proxy-store.mjs';

function makeTmpDir(prefix = 'prism-proxy-fetch-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const WIN_OS_PROXY_OUTPUT =
  '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:9999\r\n';

test('proxyMode="direct" from caller config or getConfig returns null immediately without touching disk or OS proxy', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:8888' }), 'utf8');

  let osCalls = 0;
  let diskReads = 0;
  const pfStatic = createProxyFetch({
    env: {},
    platform: 'win32',
    config: { proxyMode: 'direct' },
    thoughtConfigFile: thoughtFile,
    readFileFn: async (fp, enc) => { diskReads += 1; return fs.promises.readFile(fp, enc); },
    execFileAsyncFn: async () => { osCalls += 1; return WIN_OS_PROXY_OUTPUT; },
  });
  assert.equal(await pfStatic.resolveProxyForUrl('https://api.openai.com/v1/models'), null);
  assert.equal(diskReads, 0);
  assert.equal(osCalls, 0);

  let dynamicCfg = { proxyMode: 'direct' };
  const pfDynamic = createProxyFetch({
    env: {},
    platform: 'win32',
    getConfig: () => dynamicCfg,
    thoughtConfigFile: thoughtFile,
    readFileFn: async (fp, enc) => { diskReads += 1; return fs.promises.readFile(fp, enc); },
    execFileAsyncFn: async () => { osCalls += 1; return WIN_OS_PROXY_OUTPUT; },
  });
  assert.equal(await pfDynamic.resolveProxyForUrl('https://api.openai.com/v1/models'), null);
  assert.equal(diskReads, 0);
  assert.equal(osCalls, 0);

  dynamicCfg = { thoughtProxyEnabled: false };
  assert.equal(await pfDynamic.resolveProxyForUrl('https://api.openai.com/v1/models'), null);
  assert.equal(osCalls, 0);
});

function enableRemoteOutboundForTest(t) {
  const prev = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prev;
  });
}

test('default offline loopback-only mode blocks non-loopback proxyFetch, fetchViaProxy and fetchPinnedDirect', async () => {
  const prev = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  try {
    const pf = createProxyFetch({
      env: { HTTPS_PROXY: 'http://127.0.0.1:7777' },
      platform: 'linux',
      directFetchFn: async () => ({ ok: true, status: 200 }),
    });
    assert.equal(await pf.resolveProxyForUrl('https://api.openai.com/v1/models'), null);
    await assert.rejects(() => pf('https://api.openai.com/v1/models'), /offline_loopback_only/);
    const localRes = await pf('http://127.0.0.1:11434/v1/models');
    assert.equal(localRes.status, 200);
    const proxyInfo = { protocol: 'http:', hostname: '127.0.0.1', port: 7890 };
    await assert.rejects(() => fetchViaProxy('https://api.example.com/v1', {}, proxyInfo), /offline_loopback_only/);
    await assert.rejects(() => fetchPinnedDirect('https://api.example.com/v1', {}, '93.184.216.34'), /offline_loopback_only/);
  } finally {
    if (prev !== undefined) process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prev;
  }
});

test('proxyMode="direct" on disk blocks OS system proxy penetration even without caller getConfig', async (t) => {
  enableRemoteOutboundForTest(t);
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'direct', customProxyUrl: 'http://127.0.0.1:7890' }), 'utf8');

  let osCalls = 0;
  const directCalls = [];
  const pf = createProxyFetch({
    env: {},
    platform: 'win32',
    thoughtConfigFile: thoughtFile,
    execFileAsyncFn: async () => { osCalls += 1; return WIN_OS_PROXY_OUTPUT; },
    directFetchFn: async (url, init) => {
      directCalls.push({ url, init });
      return { ok: true, status: 200, text: async () => 'direct-ok' };
    },
  });

  assert.equal(await pf.resolveProxyForUrl('https://api.github.com/releases/latest'), null);
  assert.equal(osCalls, 0, 'disk direct mode must not penetrate to OS system proxy');

  const res = await pf('https://api.github.com/releases/latest', { method: 'GET' });
  assert.equal(res.status, 200);
  assert.equal(directCalls.length, 1);
  assert.equal(osCalls, 0);
});

test('invalidateAllProxyFetchCaches immediately clears 30s TTL caches across all instances', async (t) => {
  enableRemoteOutboundForTest(t);
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:8101' }), 'utf8');

  let clock = 50_000;
  let osPort = 9101;
  let osCalls = 0;
  const makeInstance = () => createProxyFetch({
    env: {},
    platform: 'win32',
    thoughtConfigFile: thoughtFile,
    nowFn: () => clock,
    execFileAsyncFn: async () => {
      osCalls += 1;
      return `    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:${osPort}\r\n`;
    },
  });

  const pfA = makeInstance();
  const pfB = makeInstance();

  assert.equal((await pfA.resolveProxyForUrl('https://api.example.com/a'))?.port, 8101);
  assert.equal((await pfB.resolveProxyForUrl('https://api.example.com/b'))?.port, 8101);

  // Switch disk config to direct without advancing clock (within 30s TTL)
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'direct', customProxyUrl: '' }), 'utf8');
  assert.equal((await pfA.resolveProxyForUrl('https://api.example.com/a'))?.port, 8101, 'cached within 30s TTL before invalidation');

  // Global invalidation immediately flushes both instances
  invalidateAllProxyFetchCaches();
  assert.equal(await pfA.resolveProxyForUrl('https://api.example.com/a'), null);
  assert.equal(await pfB.resolveProxyForUrl('https://api.example.com/b'), null);
  assert.equal(osCalls, 0);

  // Switch to auto -> reads OS proxy 9101
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'auto', customProxyUrl: '' }), 'utf8');
  invalidateAllProxyFetchCaches();
  assert.equal((await pfA.resolveProxyForUrl('https://api.example.com/a'))?.port, 9101);
  assert.equal(osCalls, 1);

  // Change OS proxy port to 9102 and invalidate globally -> osProxyLoader is also flushed
  osPort = 9102;
  invalidateAllProxyFetchCaches();
  assert.equal((await pfA.resolveProxyForUrl('https://api.example.com/a'))?.port, 9102);
  assert.equal(osCalls, 2);

  // Per-instance clearCache also resets cleanly
  osPort = 9103;
  pfA.clearCache();
  assert.equal((await pfA.resolveProxyForUrl('https://api.example.com/a'))?.port, 9103);
  assert.equal(osCalls, 3);
});

test('invalidateAllProxyFetchCaches prevents stale in-flight disk load from poisoning cache', async (t) => {
  enableRemoteOutboundForTest(t);
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');

  let readCount = 0;
  let releaseFirstRead;
  const firstReadGate = new Promise((resolve) => { releaseFirstRead = resolve; });

  const pf = createProxyFetch({
    env: {},
    platform: 'linux',
    thoughtConfigFile: thoughtFile,
    nowFn: () => 10_000,
    readFileFn: async () => {
      readCount += 1;
      if (readCount === 1) {
        await firstReadGate;
        return JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7001' });
      }
      return JSON.stringify({ proxyMode: 'direct', customProxyUrl: '' });
    },
  });

  const firstPromise = pf.resolveProxyForUrl('https://api.example.com/1');
  // Invalidate while first read is still in-flight
  await new Promise((r) => setTimeout(r, 10));
  invalidateAllProxyFetchCaches();
  releaseFirstRead();

  const firstRes = await firstPromise;
  assert.equal(firstRes?.port, 7001);

  // Next resolution must NOT receive poisoned 7001 cache; must re-read fresh 'direct'
  const secondRes = await pf.resolveProxyForUrl('https://api.example.com/2');
  assert.equal(secondRes, null);
  assert.equal(readCount, 2);
});

test('proxyMode="direct" (via getConfig or disk thoughtConfigFile) wins BEFORE env HTTPS_PROXY / HTTP_PROXY / ALL_PROXY', async (t) => {
  enableRemoteOutboundForTest(t);
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'direct', customProxyUrl: 'http://127.0.0.1:8888' }), 'utf8');

  const envWithProxies = {
    HTTPS_PROXY: 'http://127.0.0.1:7777',
    HTTP_PROXY: 'http://127.0.0.1:7778',
    ALL_PROXY: 'socks5h://127.0.0.1:7779',
  };

  let directCalls = 0;
  // 1) Disk thoughtConfigFile proxyMode="direct" blocks env proxies
  const pfDiskDirect = createProxyFetch({
    env: envWithProxies,
    platform: 'linux',
    thoughtConfigFile: thoughtFile,
    directFetchFn: async () => {
      directCalls += 1;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(await pfDiskDirect.resolveProxyForUrl('https://api.openai.com/v1/models'), null);
  assert.equal(await pfDiskDirect.resolveProxyForUrl('http://api.openai.com/v1/models'), null);
  await pfDiskDirect('https://api.openai.com/v1/models');
  assert.equal(directCalls, 1);

  // 2) getConfig() proxyMode="direct" blocks env proxies even if disk has custom
  fs.writeFileSync(thoughtFile, JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:8888' }), 'utf8');
  let mode = 'direct';
  const pfCfgDirect = createProxyFetch({
    env: envWithProxies,
    platform: 'linux',
    getConfig: () => ({ proxyMode: mode }),
    thoughtConfigFile: thoughtFile,
  });
  assert.equal(await pfCfgDirect.resolveProxyForUrl('https://api.openai.com/v1/models'), null);
  assert.equal(await pfCfgDirect.resolveProxyForUrl('http://api.openai.com/v1/models'), null);

  // 3) When proxyMode="custom" on disk (not direct), env proxy still wins over Ch5 customProxyUrl
  const pfDiskCustom = createProxyFetch({
    env: envWithProxies,
    platform: 'linux',
    thoughtConfigFile: thoughtFile,
  });
  assert.equal((await pfDiskCustom.resolveProxyForUrl('https://api.openai.com/v1/models'))?.port, 7777);
});

test('network proxy SSOT: proxy.json wins over legacy thought.json after one-time migration that leaves thought config untouched', async (t) => {
  const dir = makeTmpDir('prism-proxy-ssot-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proxyFile = path.join(dir, 'obsidian-prism-proxy.json');
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');
  const legacyDoc = {
    proxyMode: 'custom',
    customProxyUrl: 'http://alice:pw123@127.0.0.1:7890',
    apiKey: 'sk-keep',
  };
  const legacyRaw = `${JSON.stringify(legacyDoc, null, 2)}\n`;
  fs.writeFileSync(thoughtFile, legacyRaw, 'utf8');
  assert.equal(fs.existsSync(proxyFile), false, 'proxy SSOT file must be absent before migration');

  const snap = readProxySnapshotSync({ configDir: dir });
  assert.equal(snap.ok, true);
  assert.equal(snap.source, 'thought-legacy');
  assert.equal(snap.migrated, true);
  assert.equal(snap.proxyMode, 'custom');
  assert.equal(snap.maskedProxyUrl, 'http://\u2022\u2022\u2022\u2022@127.0.0.1:7890');
  assert.equal(snap.customProxyUrl, 'http://alice:pw123@127.0.0.1:7890');
  assert.equal(snap.hasProxyCredentials, true);

  assert.ok(fs.existsSync(proxyFile), 'migration must create obsidian-prism-proxy.json');
  const created = JSON.parse(fs.readFileSync(proxyFile, 'utf8'));
  assert.deepEqual(created, {
    version: 1,
    proxyMode: 'custom',
    customProxyUrl: 'http://alice:pw123@127.0.0.1:7890',
  });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(proxyFile).mode & 0o777, 0o600, 'migrated proxy SSOT file must be 0600');
  }
  assert.equal(fs.readFileSync(thoughtFile, 'utf8'), legacyRaw, 'legacy thought config must stay byte-for-byte untouched');

  // Subsequent reads must come from the proxy SSOT and must not re-migrate.
  const second = readProxySnapshotSync({ configDir: dir });
  assert.equal(second.source, 'proxy');
  assert.equal(second.proxyMode, 'custom');
  assert.equal(second.customProxyUrl, 'http://alice:pw123@127.0.0.1:7890');
  assert.equal(fs.readFileSync(thoughtFile, 'utf8'), legacyRaw);
});

test('network proxy SSOT: saveNetworkProxySync writes proxy.json only and direct mode beats legacy thought custom + env proxies', async (t) => {
  const dir = makeTmpDir('prism-proxy-save-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proxyFile = path.join(dir, 'obsidian-prism-proxy.json');
  const thoughtFile = path.join(dir, 'obsidian-prism-thought.json');
  const legacyRaw = `${JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' }, null, 2)}\n`;
  fs.writeFileSync(thoughtFile, legacyRaw, 'utf8');

  const saved = saveNetworkProxySync({ proxyMode: 'direct' }, { configDir: dir });
  assert.equal(saved.ok, true);
  assert.equal(saved.proxyMode, 'direct');
  assert.equal(fs.readFileSync(thoughtFile, 'utf8'), legacyRaw, 'saving proxy SSOT must never touch thought config');

  const onDisk = JSON.parse(fs.readFileSync(proxyFile, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.proxyMode, 'direct');
  assert.deepEqual(Object.keys(onDisk).sort(), ['customProxyUrl', 'proxyMode', 'version']);
  // 仅切换 proxyMode 时保留已存档的自定义代理地址（direct 模式下不会启用），但不回写 thought 配置。
  assert.equal(onDisk.customProxyUrl, 'http://127.0.0.1:7890');

  // direct from the SSOT file must win over env proxies and the legacy thought 'custom' entry.
  const pf = createProxyFetch({
    configDir: dir,
    env: { HTTPS_PROXY: 'http://127.0.0.1:9999' },
    platform: 'linux',
  });
  assert.equal(await pf.resolveProxyForUrl('https://api.example.com/v1/models'), null);
  assert.equal(await pf.resolveProxyForUrl('http://api.example.com/v1/models'), null);
  assert.equal(fs.readFileSync(thoughtFile, 'utf8'), legacyRaw);
});

test('fetchViaProxy / fetchPinnedDirect fail closed on remote plain HTTP and private pinned IPs', async (t) => {
  enableRemoteOutboundForTest(t);
  const proxyInfo = { protocol: 'http:', hostname: '127.0.0.1', port: 7890 };

  await assert.rejects(
    () => fetchViaProxy('http://api.example.com/v1', {}, proxyInfo, { allowInsecureHttp: false }),
    /Plain HTTP requires allowInsecureHttp/
  );
  await assert.rejects(
    () => fetchViaProxy('https://api.example.com/v1', {}, proxyInfo, { pinnedIp: '10.0.0.1', allowPrivateIp: false }),
    /Blocked target host for proxy request \(SSRF protection\)/
  );
  await assert.rejects(
    () => fetchPinnedDirect('http://api.example.com/v1', {}, '93.184.216.34', { allowInsecureHttp: false }),
    /Plain HTTP requires allowInsecureHttp/
  );
  await assert.rejects(
    () => fetchPinnedDirect('https://api.example.com/v1', {}, '10.0.0.1', { allowPrivateIp: false }),
    /Blocked target host \(SSRF\)/
  );
});
