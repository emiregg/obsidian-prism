import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  detectActiveTunInterface,
  isPublicDomainHost,
  verifyOutboundUrlSafety,
} from '../src/security/net-guard.mjs';
import { fetchPinnedDirect } from '../sidecars/daemon/proxy-fetch-transport.mjs';
import { createLlmProfilesService } from '../src/daemon/llm-profiles-service.mjs';
import { saveNetworkProxySync } from '../src/daemon/network-proxy-store.mjs';
import { createPromptEnhancerService } from '../vendor/prompt-enhancer/enhancer-service.mjs';
import { ThoughtTranslatorService } from '../vendor/thought-translator/translator-service.mjs';
import { safeTrustedFetch } from '../src/dlc/dlc-zip.mjs';

function mkTmp(prefix = 'prism-tun-fakeip-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeMockHttpRequest(jsonBody, captured) {
  return (options, cb) => {
    const entry = {
      hostname: options.hostname,
      port: options.port,
      servername: options.servername,
      hostHeader: options.headers?.Host || options.headers?.host,
      pinnedIp: '',
    };
    captured.push(entry);
    const lookupPromise = new Promise((resolve) => {
      if (typeof options.lookup !== 'function') return resolve('');
      options.lookup(options.hostname, { all: false }, (_err, ip) => resolve(ip || ''));
    });
    const req = new PassThrough();
    req.setTimeout = () => req;
    req.destroy = () => req;
    const origEnd = req.end.bind(req);
    req.end = (...args) => {
      origEnd(...args);
      lookupPromise.then((ip) => {
        entry.pinnedIp = ip;
        const res = new PassThrough();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        res.complete = true;
        cb(res);
        res.end(JSON.stringify(jsonBody));
      });
      return req;
    };
    return req;
  };
}

const MAC_ACTIVE_TUN = () => ({
  lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  utun0: [{ address: 'fe80::1', family: 'IPv6', internal: false }],
  utun3: [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
});

const MAC_IDLE_UTUN_ONLY = () => ({
  lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  utun0: [{ address: 'fe80::aede:48ff:fe00:1122', family: 'IPv6', internal: false }],
  awdl0: [{ address: 'fe80::2', family: 'IPv6', internal: false }],
});

const LINUX_ACTIVE_TUN = () => ({
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  eth0: [{ address: '192.168.1.30', family: 'IPv4', internal: false }],
  mihomo0: [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
});

const WIN_ACTIVE_TUN = () => ({
  'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  Ethernet: [{ address: '192.168.1.50', family: 'IPv4', internal: false }],
  'Clash': [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
});

const WIN_PHYSICAL_ONLY = () => ({
  'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  'Ethernet 2': [{ address: '192.168.1.50', family: 'IPv4', internal: false }],
  'Wi-Fi': [{ address: '192.168.1.51', family: 'IPv4', internal: false }],
  'vEthernet (Default Switch)': [{ address: '172.25.16.1', family: 'IPv4', internal: false }],
  '以太网': [{ address: '192.168.1.52', family: 'IPv4', internal: false }],
});

test('detectActiveTunInterface accurately detects active TUN across macOS/Linux/Windows while ignoring idle utun and physical NICs', () => {
  assert.equal(detectActiveTunInterface({ platform: 'darwin', networkInterfacesFn: MAC_ACTIVE_TUN }), true);
  assert.equal(detectActiveTunInterface({ platform: 'darwin', networkInterfacesFn: MAC_IDLE_UTUN_ONLY }), false);
  assert.equal(detectActiveTunInterface({ platform: 'linux', networkInterfacesFn: LINUX_ACTIVE_TUN }), true);
  assert.equal(detectActiveTunInterface({ platform: 'win32', networkInterfacesFn: WIN_ACTIVE_TUN }), true);
  assert.equal(detectActiveTunInterface({ platform: 'win32', networkInterfacesFn: WIN_PHYSICAL_ONLY }), false);
  assert.equal(
    detectActiveTunInterface({
      platform: 'win32',
      networkInterfacesFn: () => ({
        Wintun: [{ address: '169.254.12.34', family: 'IPv4', internal: false }],
      }),
    }),
    false,
    'Disconnected APIPA-only virtual interface must not count as active TUN'
  );
  assert.equal(
    detectActiveTunInterface({
      platform: 'win32',
      networkInterfacesFn: () => ({
        CustomVPN: [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
      }),
    }),
    true,
    'Interface carrying 198.18.0.0/15 Fake-IP range must be detected regardless of name'
  );
  assert.equal(isPublicDomainHost('api.openai.com'), true);
  assert.equal(isPublicDomainHost('198.18.0.1'), false);
  assert.equal(isPublicDomainHost('my-nas.local'), false);
  assert.equal(isPublicDomainHost('internal-db'), false);
});

function enableRemoteOutboundForTest(t) {
  const prev = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prev;
  });
}

test('verifyOutboundUrlSafety: blocks non-loopback by default; with remote opt-in allows TUN Fake-IP in auto mode while blocking without TUN, literal IPs, mixed private IPs, and direct mode', async (t) => {
  // 0) Default offline loopback-only mode blocks non-loopback hosts before DNS/TUN
  const prev = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  try {
    await assert.rejects(
      () =>
        verifyOutboundUrlSafety('https://api.openai.com/v1/models', {
          proxyMode: 'auto',
          platform: 'darwin',
          networkInterfacesFn: MAC_ACTIVE_TUN,
          dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
        }),
      /offline loopback-only mode/i
    );
  } finally {
    if (prev !== undefined) process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prev;
  }

  enableRemoteOutboundForTest(t);

  // 1) Public domain + TUN + auto -> allowed with tunFakeIp=true
  const okMac = await verifyOutboundUrlSafety('https://api.openai.com/v1/models', {
    proxyMode: 'auto',
    platform: 'darwin',
    networkInterfacesFn: MAC_ACTIVE_TUN,
    dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
  });
  assert.equal(okMac.ok, true);
  assert.equal(okMac.tunFakeIp, true);
  assert.deepEqual(okMac.resolvedAddresses, ['198.18.0.42']);

  const okWin = await verifyOutboundUrlSafety('https://api.anthropic.com/v1/models', {
    proxyMode: 'auto',
    platform: 'win32',
    networkInterfacesFn: WIN_ACTIVE_TUN,
    dnsLookup: async () => [{ address: '198.19.12.34', family: 4 }],
  });
  assert.equal(okWin.ok, true);
  assert.equal(okWin.tunFakeIp, true);
  assert.deepEqual(okWin.resolvedAddresses, ['198.19.12.34']);

  // 2) No TUN + auto -> blocked with Fake-IP / TUN troubleshooting guidance
  await assert.rejects(
    () =>
      verifyOutboundUrlSafety('https://api.openai.com/v1/models', {
        proxyMode: 'auto',
        platform: 'darwin',
        networkInterfacesFn: MAC_IDLE_UTUN_ONLY,
        dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
      }),
    (err) => {
      assert.match(err.message, /SSRF \/ DNS Rebinding protection/i);
      assert.match(err.message, /TUN/i);
      assert.match(err.message, /fake-ip-filter/i);
      return true;
    }
  );

  // 3) Literal 198.18.x.x / 198.19.x.x / embedded IPv6 ALWAYS blocked even with active TUN & allowPrivateIp=true
  for (const lit of [
    'http://198.18.0.1/v1',
    'https://198.19.255.10/v1',
    'http://[::ffff:198.18.0.42]/v1',
    'http://[64:ff9b::198.18.0.1]/v1',
  ]) {
    await assert.rejects(
      () =>
        verifyOutboundUrlSafety(lit, {
          proxyMode: 'auto',
          allowPrivateIp: true,
          allowTunFakeIp: true,
          platform: 'darwin',
          networkInterfacesFn: MAC_ACTIVE_TUN,
        }),
      /private or reserved|SSRF/i,
      `Literal ${lit} must ALWAYS be blocked even with TUN`
    );
  }

  // Non-public hostnames (.local / single-label) also rejected even with TUN
  for (const localUrl of ['https://my-nas.local/v1', 'https://intranet/v1', 'https://api.internal/v1']) {
    await assert.rejects(
      () =>
        verifyOutboundUrlSafety(localUrl, {
          proxyMode: 'auto',
          platform: 'darwin',
          networkInterfacesFn: MAC_ACTIVE_TUN,
          dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
        }),
      /SSRF/i
    );
  }

  // 4) Core SSRF IPs (loopback / metadata / RFC1918 / IPv6 ULA / link-local) ALWAYS blocked even with TUN
  const coreBlockedIps = [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '0.0.0.0',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ];
  for (const badIp of coreBlockedIps) {
    await assert.rejects(
      () =>
        verifyOutboundUrlSafety('https://api.openai.com/v1', {
          proxyMode: 'auto',
          platform: 'darwin',
          networkInterfacesFn: MAC_ACTIVE_TUN,
          dnsLookup: async () => [{ address: badIp, family: badIp.includes(':') ? 6 : 4 }],
        }),
      /SSRF/i,
      `Blocked IP ${badIp} must remain rejected even with TUN`
    );
    await assert.rejects(
      () =>
        verifyOutboundUrlSafety('https://api.openai.com/v1', {
          proxyMode: 'auto',
          platform: 'darwin',
          networkInterfacesFn: MAC_ACTIVE_TUN,
          dnsLookup: async () => [
            { address: '198.18.0.42', family: 4 },
            { address: badIp, family: badIp.includes(':') ? 6 : 4 },
          ],
        }),
      /SSRF/i,
      `Mixed Fake-IP + ${badIp} must remain rejected`
    );
  }

  // 5) Non-auto modes (direct / custom without proxy) MUST NOT allow Fake-IP even with active TUN
  for (const mode of ['direct', 'custom']) {
    await assert.rejects(
      () =>
        verifyOutboundUrlSafety('https://api.openai.com/v1', {
          proxyMode: mode,
          platform: 'darwin',
          networkInterfacesFn: MAC_ACTIVE_TUN,
          dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
        }),
      /SSRF/i,
      `proxyMode=${mode} without explicit proxy must reject Fake-IP even with TUN`
    );
  }
});

test('LlmProfilesService, PromptEnhancerService & ThoughtTranslatorService work under pure TUN Fake-IP in auto mode (when remote outbound opted in) while safeTrustedFetch stays offline-disabled', async (t) => {
  enableRemoteOutboundForTest(t);
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) LlmProfilesService: auto + TUN succeeds & pins 198.18.0.42 with original Host/SNI
  const capturedLlm = [];
  const llmSvc = createLlmProfilesService({
    configDir: dir,
    legacyConfigDir: dir,
    dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
    networkInterfacesFn: MAC_ACTIVE_TUN,
  });
  const okLlm = await llmSvc.fetchModels(
    { protocol: 'openai-compat', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tun-test-1234', useProxy: true },
    {
      env: {},
      platform: 'darwin',
      execFileAsyncFn: async () => '',
      requestImpl: makeMockHttpRequest({ data: [{ id: 'gpt-4o-tun' }] }, capturedLlm),
    }
  );
  assert.equal(okLlm.ok, true, okLlm.error);
  assert.deepEqual(okLlm.models, ['gpt-4o-tun']);
  assert.equal(capturedLlm.length, 1);
  assert.equal(capturedLlm[0].pinnedIp, '198.18.0.42');
  assert.equal(capturedLlm[0].servername, 'api.openai.com');

  // No TUN -> blocked with Fake-IP guidance in error
  const noTunLlm = await llmSvc.fetchModels(
    { protocol: 'openai-compat', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tun-test-1234', useProxy: true },
    {
      env: {},
      platform: 'darwin',
      networkInterfacesFn: MAC_IDLE_UTUN_ONLY,
      execFileAsyncFn: async () => '',
      requestImpl: makeMockHttpRequest({ data: [] }, []),
    }
  );
  assert.equal(noTunLlm.ok, false);
  assert.equal(noTunLlm.code, 'ssrf_blocked');
  assert.match(noTunLlm.error, /fake-ip-filter/i);

  // useProxy=false -> direct mode -> blocked even with active TUN
  const noProxyLlm = await llmSvc.fetchModels(
    { protocol: 'openai-compat', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tun-test-1234', useProxy: false },
    {
      env: {},
      platform: 'darwin',
      execFileAsyncFn: async () => '',
      requestImpl: makeMockHttpRequest({ data: [] }, []),
    }
  );
  assert.equal(noProxyLlm.ok, false);
  assert.equal(noProxyLlm.code, 'ssrf_blocked');

  // Global proxyMode='direct' -> blocked even with active TUN & useProxy=true
  saveNetworkProxySync({ proxyMode: 'direct', customProxyUrl: '' }, { configDir: dir, legacyConfigDir: dir });
  const directDiskLlm = await llmSvc.fetchModels(
    { protocol: 'openai-compat', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tun-test-1234', useProxy: true },
    {
      env: {},
      platform: 'darwin',
      execFileAsyncFn: async () => '',
      requestImpl: makeMockHttpRequest({ data: [] }, []),
    }
  );
  assert.equal(directDiskLlm.ok, false);
  assert.equal(directDiskLlm.code, 'ssrf_blocked');

  // Restore proxyMode='auto'
  saveNetworkProxySync({ proxyMode: 'auto', customProxyUrl: '' }, { configDir: dir, legacyConfigDir: dir });

  // 2) PromptEnhancerService: auto + TUN succeeds
  const capturedPe = [];
  const peSvc = createPromptEnhancerService({
    configDir: dir,
    legacyConfigDir: dir,
    getEnabled: () => true,
    env: {},
    platform: 'win32',
    execFileAsyncFn: async () => '',
    dnsLookup: async () => [{ address: '198.18.0.88', family: 4 }],
    networkInterfacesFn: WIN_ACTIVE_TUN,
    requestImpl: makeMockHttpRequest({ data: [{ id: 'pe-tun-model' }] }, capturedPe),
  });
  t.after(() => peSvc.dispose?.());
  const okPe = await peSvc.fetchModels({
    protocol: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-pe-tun-1234',
    useProxy: true,
  });
  assert.equal(okPe.ok, true, okPe.error);
  assert.deepEqual(okPe.models, ['pe-tun-model']);
  assert.equal(capturedPe.length, 1);
  assert.equal(capturedPe[0].pinnedIp, '198.18.0.88');
  assert.equal(capturedPe[0].servername, 'api.openai.com');

  // 3) ThoughtTranslatorService (with allowPrivateIp: false): auto + TUN allows _fetchPinnedDirect with 198.18.0.42
  const ttCfg = path.join(dir, 'obsidian-prism-thought.json');
  fs.writeFileSync(ttCfg, JSON.stringify({ proxyMode: 'auto', customProxyUrl: '' }), 'utf8');
  const ttSvc = new ThoughtTranslatorService({
    configDir: dir,
    configFile: ttCfg,
    cacheFile: path.join(dir, 'tt-cache.json'),
    allowInsecureHttp: false,
    allowPrivateIp: false,
    proxyEnv: {},
    proxyPlatform: 'darwin',
    proxyExecFileAsync: async () => '',
    dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
    networkInterfacesFn: MAC_ACTIVE_TUN,
  });
  t.after(() => ttSvc.dispose?.());

  const capturedTt = [];
  ttSvc._fetchPinnedDirect = async (url, _init, pinnedIp, reqOpts) => {
    capturedTt.push({ url, pinnedIp, allowTunFakeIp: reqOpts?.allowTunFakeIp });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: 'tt-tun-model' }] }),
    };
  };
  const ttModels = await ttSvc.fetchModels({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tt-tun' });
  assert.equal(ttModels.ok, true, ttModels.error);
  assert.deepEqual(ttModels.models, ['tt-tun-model']);
  assert.deepEqual(capturedTt, [{ url: 'https://api.openai.com/v1/models', pinnedIp: '198.18.0.42', allowTunFakeIp: true }]);

  // direct override on ThoughtTranslatorService -> blocked even with active TUN
  const ttDirect = await ttSvc.fetchModels({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tt-tun', proxyMode: 'direct' });
  assert.equal(ttDirect.ok, false);
  assert.match(String(ttDirect.error || ''), /SSRF|Blocked/i);

  // fetchPinnedDirect refuses 198.18.x.x unless allowTunFakeIp=true AND targetHost is domain (never literal IP)
  await assert.rejects(
    () => fetchPinnedDirect('https://api.openai.com/v1', {}, '198.18.0.42', { allowPrivateIp: false }),
    /Blocked target host/i
  );
  await assert.rejects(
    () => fetchPinnedDirect('https://198.18.0.42/v1', {}, '198.18.0.42', { allowPrivateIp: false, allowTunFakeIp: true }),
    /Blocked target host/i
  );

  // 4) safeTrustedFetch (DLC download): unconditionally disabled offline even when remote outbound is opted in
  await assert.rejects(
    () =>
      safeTrustedFetch('https://rmvdesi.github.io/obsidian-prism/dlc/manifest.json', {
        env: {},
        platform: 'darwin',
        execFileAsyncFn: async () => '',
        proxyConfig: { proxyMode: 'auto' },
        dnsLookup: async () => [{ address: '198.18.0.55', family: 4 }],
        networkInterfacesFn: MAC_ACTIVE_TUN,
        directFetchFn: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => '{"packs":[]}' }),
      }),
    /remote_dlc_disabled_offline/
  );
});
