import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  UpdateService,
  LATEST_RELEASE_API,
} from '../sidecars/daemon/update-service.mjs';
import { safeTrustedFetch } from '../src/dlc/dlc-zip.mjs';
import {
  SYSTEM_PROXY_CACHE_TTL_MS,
  createProxyFetch,
  detectOsSystemProxyAsync,
  maskProxyUrl,
  parseMacScutilProxyOutput,
  parseNoProxyList,
  parseProxyUrl,
  parseWindowsRegProxyOutput,
  redactProxySecrets,
  shouldBypassProxy,
  validateProxyUrl,
} from '../sidecars/daemon/proxy-fetch.mjs';

// Minimal pure-JS ASN.1 DER X.509 v3 self-signed cert builder (zero external binaries)
function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}
const derSeq = (...items) => derTag(0x30, items);
const derSet = (...items) => derTag(0x31, items);
const derInt = (val) => {
  const b = Buffer.isBuffer(val) ? val : Buffer.from([val]);
  return derTag(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
};
const derBitStr = (buf) => derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
const derOctet = (buf) => derTag(0x04, buf);
const derOid = (bytes) => derTag(0x06, Buffer.from(bytes));
const derUtf8 = (s) => derTag(0x0c, Buffer.from(s, 'utf8'));
const derUtc = (s) => derTag(0x17, Buffer.from(s, 'ascii'));

function createTestTlsPair(dnsNames = ['api.github.com', 'github.com', 'objects.githubusercontent.com']) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const oidSha256Rsa = derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]);
  const algId = derSeq(oidSha256Rsa, Buffer.from([0x05, 0x00]));
  const name = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derUtf8('PrismTestCA'))));
  const validity = derSeq(derUtc('240101000000Z'), derUtc('350101000000Z'));
  const sanEntries = [
    ...dnsNames.map((d) => derTag(0x82, Buffer.from(d, 'ascii'))),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ];
  const exts = derTag(
    0xa3,
    derSeq(
      derSeq(derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derOctet(derSeq(Buffer.from([0x01, 0x01, 0xff])))),
      derSeq(derOid([0x55, 0x1d, 0x11]), derOctet(derSeq(...sanEntries)))
    )
  );
  const serialBytes = crypto.randomBytes(8);
  serialBytes[0] = (serialBytes[0] & 0x7f) || 0x01;
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(serialBytes),
    algId,
    name,
    validity,
    name,
    spki,
    exts
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const derCert = derSeq(tbs, algId, derBitStr(sig));
  const b64 = derCert.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => resolve());
  });
}

test('proxy URL validation, masking, and credential redaction prevent leaks and SSRF', () => {
  assert.equal(validateProxyUrl('').ok, true);
  assert.equal(parseProxyUrl('127.0.0.1:7890')?.href, 'http://127.0.0.1:7890/');
  assert.equal(parseProxyUrl('socks5h://u%401:p%232@127.0.0.1:1080')?.username, 'u@1');
  assert.equal(parseProxyUrl('socks5h://u%401:p%232@127.0.0.1:1080')?.password, 'p#2');
  assert.equal(validateProxyUrl('ftp://127.0.0.1:21').reason, 'unsupported-protocol');
  assert.equal(validateProxyUrl('http://127.0.0.1:7890\r\nInjected: 1').reason, 'control-chars');
  assert.equal(validateProxyUrl('http://169.254.169.254:80').reason, 'blocked-ssrf-host');
  assert.equal(validateProxyUrl('http://metadata.google.internal:80').reason, 'blocked-ssrf-host');
  assert.equal(validateProxyUrl(`socks5h://${'a'.repeat(256)}:pw@127.0.0.1:1080`).reason, 'credentials-too-long');

  assert.equal(maskProxyUrl('http://alice:s3cr3t@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(maskProxyUrl('socks5h://127.0.0.1:1080'), 'socks5h://127.0.0.1:1080');

  const proxyInfo = parseProxyUrl('http://alice%40corp:p%40ssSecret@127.0.0.1:7890');
  const b64 = Buffer.from('alice@corp:p@ssSecret', 'utf8').toString('base64');
  const dirty = `Connect failed via http://alice%40corp:p%40ssSecret@127.0.0.1:7890 Proxy-Authorization: Basic ${b64} user=alice@corp pass=p@ssSecret`;
  const clean = redactProxySecrets(dirty, proxyInfo);
  assert.equal(clean.includes('p@ssSecret'), false);
  assert.equal(clean.includes('p%40ssSecret'), false);
  assert.equal(clean.includes('alice@corp'), false);
  assert.equal(clean.includes(b64), false);
});

test('NO_PROXY parsing and matching cover loopback, suffixes, wildcards, ports, CIDRs, and <local>', () => {
  assert.deepEqual(parseNoProxyList('localhost, 127.0.0.1; *.internal  10.0.0.0/8'), [
    'localhost', '127.0.0.1', '*.internal', '10.0.0.0/8',
  ]);
  assert.equal(shouldBypassProxy('https://127.0.0.1:8080/a', []), true);
  assert.equal(shouldBypassProxy('https://localhost/a', []), true);
  assert.equal(shouldBypassProxy('https://[::1]/a', []), true);
  assert.equal(shouldBypassProxy('https://printer.local/a', []), true);

  const rules = ['.github.com', '*.githubusercontent.com', '10.0.0.0/8', 'example.org:8443', '<local>'];
  assert.equal(shouldBypassProxy('https://api.github.com/repos', rules), true);
  assert.equal(shouldBypassProxy('https://objects.githubusercontent.com/x', rules), true);
  assert.equal(shouldBypassProxy('http://10.24.5.6/file', rules), true);
  assert.equal(shouldBypassProxy('https://intranet/api', rules), true);
  assert.equal(shouldBypassProxy('https://example.org:8443/api', rules), true);
  assert.equal(shouldBypassProxy('https://example.org:443/api', rules), false);
  assert.equal(shouldBypassProxy('https://pypi.org/simple', rules), false);
  assert.equal(shouldBypassProxy('https://api.github.com/repos', ['*']), true);
});

test('Windows registry and macOS scutil system proxy output parsers handle disabled, shared, multi-proto, and bypass rules', () => {
  const winDisabled = parseWindowsRegProxyOutput(
    '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n'
  );
  assert.equal(winDisabled.enabled, false);

  const winShared = parseWindowsRegProxyOutput(
    '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n    ProxyOverride    REG_SZ    localhost;127.*;<local>\r\n'
  );
  assert.equal(winShared.enabled, true);
  assert.equal(winShared.http?.port, 7890);
  assert.equal(winShared.https?.port, 7890);
  assert.deepEqual(winShared.bypass, ['localhost', '127.*', '<local>']);

  const winMulti = parseWindowsRegProxyOutput(
    '    ProxyEnable    REG_DWORD    1\r\n    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892\r\n'
  );
  assert.equal(winMulti.enabled, true);
  assert.equal(winMulti.http?.port, 7890);
  assert.equal(winMulti.https?.port, 7891);
  assert.equal(winMulti.socks?.protocol, 'socks5h:');
  assert.equal(winMulti.socks?.port, 7892);

  const macOut = parseMacScutilProxyOutput([
    '<dictionary> {',
    '  ExceptionsList : <array> {',
    '    0 : *.local',
    '    1 : 169.254/16',
    '  }',
    '  HTTPEnable : 1',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPPort : 7890',
    '  HTTPSEnable : 1',
    '  HTTPSProxy : 127.0.0.1',
    '  HTTPSPort : 7891',
    '  SOCKSEnable : 1',
    '  SOCKSProxy : ::1',
    '  SOCKSPort : 1080',
    '}',
  ].join('\n'));
  assert.equal(macOut.enabled, true);
  assert.equal(macOut.http?.port, 7890);
  assert.equal(macOut.https?.port, 7891);
  assert.equal(macOut.socks?.hostname, '::1');
  assert.equal(macOut.socks?.port, 1080);
  assert.deepEqual(macOut.bypass, ['*.local', '169.254/16']);
});

test('detectOsSystemProxyAsync enforces strict offline zero-probe by default and windowsHide=true, shell=false, timeout, and Linux no-op when opt-in enabled', async () => {
  const prevAllow = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  try {
    let offlineProbes = 0;
    const offlineCfg = await detectOsSystemProxyAsync({
      platform: 'win32',
      timeoutMs: 1200,
      execFileFn: () => {
        offlineProbes += 1;
        throw new Error('must not probe OS proxy in strict offline mode');
      },
    });
    assert.equal(offlineCfg, null);
    assert.equal(offlineProbes, 0);

    const seen = [];
    const winCfg = await detectOsSystemProxyAsync({
      platform: 'win32',
      timeoutMs: 1200,
      allowRemoteOutbound: true,
      execFileFn: (file, args, opts, cb) => {
        seen.push({ file, args, opts });
        cb(null, '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n');
      },
    });
    assert.equal(winCfg.enabled, true);
    assert.match(seen[0].file, /reg\.exe$/i);
    assert.equal(seen[0].opts.windowsHide, true);
    assert.equal(seen[0].opts.shell, false);
    assert.equal(seen[0].opts.timeout, 1200);

    const linuxCfg = await detectOsSystemProxyAsync({
      platform: 'linux',
      allowRemoteOutbound: true,
      execFileFn: () => { throw new Error('must not spawn on linux'); },
    });
    assert.equal(linuxCfg.enabled, false);
  } finally {
    if (prevAllow === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prevAllow;
  }
});

function enableRemoteOutboundForTest(t) {
  const prev = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prev;
  });
}

test('proxy resolution priority: (1) Env + NO_PROXY > (2) Ch5 customProxyUrl > (3) OS proxy (TTL + dedup) > (4) direct fallback', async (t) => {
  enableRemoteOutboundForTest(t);
  assert.equal(LATEST_RELEASE_API, '', 'upstream LATEST_RELEASE_API must be severed offline');
  const sampleUrl = 'https://api.example.com/v1/models';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-proxy-pri-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const thoughtCfgPath = path.join(tmpDir, 'obsidian-prism-thought.json');
  fs.writeFileSync(thoughtCfgPath, JSON.stringify({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:8888' }), 'utf8');

  let osCalls = 0;
  let clock = 10_000;
  const mockExecFile = (_file, _args, _opts, cb) => {
    osCalls += 1;
    setTimeout(() => cb(null, '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:9999\r\n'), 30);
  };

  // 1) Env wins over Ch5 and OS without spawning OS probe
  const pfEnv = createProxyFetch({
    env: { HTTPS_PROXY: 'http://127.0.0.1:7777', NO_PROXY: 'objects.githubusercontent.com' },
    platform: 'win32',
    execFileFn: mockExecFile,
    thoughtConfigFile: thoughtCfgPath,
    nowFn: () => clock,
  });
  assert.equal((await pfEnv.resolveProxyForUrl(sampleUrl))?.port, 7777);
  assert.equal(await pfEnv.resolveProxyForUrl('https://objects.githubusercontent.com/file'), null);
  assert.equal(osCalls, 0);

  // 2) Ch5 customProxyUrl wins over OS when Env is empty
  const pfCh5 = createProxyFetch({
    env: {},
    platform: 'win32',
    execFileFn: mockExecFile,
    thoughtConfigFile: thoughtCfgPath,
    nowFn: () => clock,
  });
  assert.equal((await pfCh5.resolveProxyForUrl(sampleUrl))?.port, 8888);
  assert.equal(osCalls, 0);

  // 2b) Ch5 proxyMode="auto" or "direct" does NOT use customProxyUrl, falls through to (3) OS proxy
  fs.writeFileSync(thoughtCfgPath, JSON.stringify({ proxyMode: 'auto', customProxyUrl: 'http://127.0.0.1:8888' }), 'utf8');
  pfCh5.clearCache();
  const concurrent = await Promise.all([
    pfCh5.resolveProxyForUrl(sampleUrl),
    pfCh5.resolveProxyForUrl(sampleUrl),
    pfCh5.resolveProxyForUrl(sampleUrl),
  ]);
  assert.equal(osCalls, 1, 'concurrent OS probes must coalesce into 1 execFile call');
  for (const p of concurrent) assert.equal(p?.port, 9999);

  // Within TTL -> still 1 call; after TTL -> 2 calls
  assert.equal((await pfCh5.resolveProxyForUrl(sampleUrl))?.port, 9999);
  assert.equal(osCalls, 1);
  clock += SYSTEM_PROXY_CACHE_TTL_MS + 1;
  assert.equal((await pfCh5.resolveProxyForUrl(sampleUrl))?.port, 9999);
  assert.equal(osCalls, 2);

  // 2c) Injected getConfig() with thoughtProxyUrl wins over disk/OS unless disabled
  let cfgDynamic = { proxyMode: 'custom', thoughtProxyUrl: 'http://127.0.0.1:6666' };
  const pfDyn = createProxyFetch({
    env: {},
    platform: 'linux',
    getConfig: () => cfgDynamic,
    thoughtConfigFile: thoughtCfgPath,
  });
  assert.equal((await pfDyn.resolveProxyForUrl(sampleUrl))?.port, 6666);
  cfgDynamic = { proxyMode: 'direct', thoughtProxyUrl: 'http://127.0.0.1:6666' };
  assert.equal(await pfDyn.resolveProxyForUrl(sampleUrl), null);

  // 3b) macOS scutil --proxy integration + ExceptionsList bypass
  const pfMac = createProxyFetch({
    env: {},
    platform: 'darwin',
    thoughtConfigFile: path.join(tmpDir, 'missing.json'),
    execFileFn: (file, args, _opts, cb) => {
      assert.equal(file, '/usr/sbin/scutil');
      assert.deepEqual(args, ['--proxy']);
      cb(null, 'ExceptionsList : <array> {\n  0 : objects.githubusercontent.com\n}\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7895\n');
    },
  });
  assert.equal((await pfMac.resolveProxyForUrl(sampleUrl))?.port, 7895);
  assert.equal(await pfMac.resolveProxyForUrl('https://objects.githubusercontent.com/file'), null);

  // 4) No proxy anywhere -> falls back to directFetchFn
  const directCalls = [];
  const pfDirect = createProxyFetch({
    env: {},
    platform: 'linux',
    thoughtConfigFile: path.join(tmpDir, 'nonexistent.json'),
    directFetchFn: async (url, init) => {
      directCalls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const directRes = await pfDirect(sampleUrl, { method: 'GET' });
  assert.equal(directRes.status, 200);
  assert.equal(directCalls.length, 1);
});

test('proxyFetch streams 6MB binary via 127.0.0.1 CONNECT proxy with Basic auth while UpdateService stays offline-disabled', async (t) => {
  enableRemoteOutboundForTest(t);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-upd-proxy-e2e-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const tlsPair = createTestTlsPair();
  const largePayload = crypto.randomBytes(6 * 1024 * 1024 + 12345);
  const payloadSha256 = crypto.createHash('sha256').update(largePayload).digest('hex');
  const connectAuthorities = [];
  const authHeadersSeen = [];

  const originServer = https.createServer({ key: tlsPair.key, cert: tlsPair.cert }, (req, res) => {
    if (req.url === '/github-production-release-asset/999/blob.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(largePayload.length) });
      const chunk = 256 * 1024;
      let offset = 0;
      const pushNext = () => {
        if (offset >= largePayload.length) { res.end(); return; }
        const end = Math.min(offset + chunk, largePayload.length);
        res.write(largePayload.subarray(offset, end));
        offset = end;
        setImmediate(pushNext);
      };
      pushNext();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const originAddr = await listenServer(originServer);
  t.after(() => closeServer(originServer));

  const expectedAuth = `Basic ${Buffer.from('proxyUser:s3cret#Pass', 'utf8').toString('base64')}`;
  const activeTunnelSockets = new Set();
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    activeTunnelSockets.add(clientSocket);
    clientSocket.once('close', () => activeTunnelSockets.delete(clientSocket));
    connectAuthorities.push(req.url);
    authHeadersSeen.push(req.headers['proxy-authorization'] || '');
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const targetSock = net.connect(originAddr.port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) targetSock.write(head);
      targetSock.pipe(clientSocket);
      clientSocket.pipe(targetSock);
    });
    activeTunnelSockets.add(targetSock);
    targetSock.once('close', () => {
      activeTunnelSockets.delete(targetSock);
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.once('close', () => {
      if (!targetSock.destroyed) targetSock.destroy();
    });
    targetSock.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => targetSock.destroy());
  });
  const proxyAddr = await listenServer(proxyServer);
  t.after(async () => {
    for (const s of activeTunnelSockets) {
      try { s.destroy(); } catch {}
    }
    await closeServer(proxyServer);
  });

  // 1) UpdateService stays strictly offline even with HTTPS_PROXY configured
  const svc = new UpdateService({
    platform: 'win32',
    currentVersion: '1.0.9-beta.2',
    tmpRoot,
    proxyOptions: {
      env: { HTTPS_PROXY: `http://proxyUser:s3cret%23Pass@127.0.0.1:${proxyAddr.port}` },
      tlsOptions: { ca: tlsPair.cert },
    },
  });
  const chk = await svc.checkForUpdates({ force: true });
  assert.equal(chk.ok, true);
  assert.equal(chk.disabled, true);
  assert.equal(chk.offline, true);
  assert.equal(chk.hasUpdate, false);
  const appRes = await svc.applyReleaseUpdate({ confirm: true });
  assert.equal(appRes.ok, false);
  assert.equal(appRes.error, 'updates_disabled_offline');
  assert.deepEqual(connectAuthorities, [], 'UpdateService must make zero proxy connections offline');

  // 2) createProxyFetch itself still streams 6MB via authenticated CONNECT tunnel when remote outbound is opted in
  const pf = createProxyFetch({
    env: { HTTPS_PROXY: `http://proxyUser:s3cret%23Pass@127.0.0.1:${proxyAddr.port}` },
    tlsOptions: { ca: tlsPair.cert },
    directFetchFn: () => { throw new Error('directFetchFn must not be called when HTTPS_PROXY is active'); },
  });
  const res = await pf('https://objects.githubusercontent.com/github-production-release-asset/999/blob.bin');
  assert.equal(res.status, 200);
  const receivedBuf = Buffer.from(await res.arrayBuffer());
  assert.equal(receivedBuf.length, largePayload.length);
  assert.equal(crypto.createHash('sha256').update(receivedBuf).digest('hex'), payloadSha256);
  assert.deepEqual(connectAuthorities, ['objects.githubusercontent.com:443']);
  assert.equal(authHeadersSeen[0], expectedAuth);
});

test('SOCKS5h proxy with auth works end-to-end via proxyFetch and proxy failure errors redact credentials (UpdateService stays offline)', async (t) => {
  enableRemoteOutboundForTest(t);
  const tlsPair = createTestTlsPair();
  const originServer = https.createServer({ key: tlsPair.key, cert: tlsPair.cert }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const originAddr = await listenServer(originServer);
  t.after(() => closeServer(originServer));

  const seenDomains = [];
  const activeSocksSockets = new Set();
  const socksServer = net.createServer((client) => {
    activeSocksSockets.add(client);
    client.once('close', () => activeSocksSockets.delete(client));
    let step = 'greet';
    let buf = Buffer.alloc(0);
    client.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (step === 'greet') {
          if (buf.length < 2) return;
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          buf = buf.subarray(2 + nMethods);
          step = 'auth';
          client.write(Buffer.from([0x05, 0x02])); // require user/pass auth
        } else if (step === 'auth') {
          if (buf.length < 2) return;
          const uLen = buf[1];
          if (buf.length < 3 + uLen) return;
          const pLen = buf[2 + uLen];
          if (buf.length < 3 + uLen + pLen) return;
          const user = buf.subarray(2, 2 + uLen).toString('utf8');
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
          buf = buf.subarray(3 + uLen + pLen);
          if (user !== 'socksUser' || pass !== 'socksSecret!') {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
          step = 'req';
          client.write(Buffer.from([0x01, 0x00]));
        } else if (step === 'req') {
          if (buf.length < 5) return;
          const atyp = buf[3];
          if (atyp === 0x03) {
            const dLen = buf[4];
            if (buf.length < 7 + dLen) return;
            const domain = buf.subarray(5, 5 + dLen).toString('utf8');
            seenDomains.push(domain);
            buf = buf.subarray(7 + dLen);
            step = 'relay';
            const upstream = net.connect(originAddr.port, '127.0.0.1', () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
              if (buf.length) upstream.write(buf);
              upstream.pipe(client);
              client.pipe(upstream);
            });
            activeSocksSockets.add(upstream);
            upstream.once('close', () => {
              activeSocksSockets.delete(upstream);
              if (!client.destroyed) client.destroy();
            });
            client.once('close', () => {
              if (!upstream.destroyed) upstream.destroy();
            });
            upstream.on('error', () => client.destroy());
            client.on('error', () => upstream.destroy());
            return;
          }
        } else {
          return;
        }
      }
    });
  });
  const socksAddr = await listenServer(socksServer);
  t.after(async () => {
    for (const s of activeSocksSockets) {
      try { s.destroy(); } catch {}
    }
    await closeServer(socksServer);
  });

  // UpdateService makes 0 SOCKS5h connections offline
  const svcOffline = new UpdateService({
    currentVersion: '1.0.9-beta.2',
    proxyOptions: {
      env: { ALL_PROXY: `socks5h://socksUser:socksSecret!@127.0.0.1:${socksAddr.port}` },
      tlsOptions: { ca: tlsPair.cert },
    },
  });
  const offlineRes = await svcOffline.checkForUpdates({ force: true });
  assert.equal(offlineRes.disabled, true);
  assert.deepEqual(seenDomains, []);

  // proxyFetch works over SOCKS5h with valid credentials
  const pfOk = createProxyFetch({
    env: { ALL_PROXY: `socks5h://socksUser:socksSecret!@127.0.0.1:${socksAddr.port}` },
    tlsOptions: { ca: tlsPair.cert },
  });
  const resOk = await pfOk('https://api.github.com/ping');
  assert.equal(resOk.status, 200);
  assert.deepEqual(seenDomains, ['api.github.com']);

  // Bad SOCKS5 password -> fails with redacted error (no wrongSecret99 / socksUser leaked)
  const pfBad = createProxyFetch({
    env: { ALL_PROXY: `socks5h://socksUser:wrongSecret99@127.0.0.1:${socksAddr.port}` },
    tlsOptions: { ca: tlsPair.cert },
  });
  await assert.rejects(
    () => pfBad('https://api.github.com/ping'),
    (err) => {
      const msg = String(err?.message || err || '');
      assert.equal(msg.includes('wrongSecret99'), false);
      assert.equal(msg.includes('socksUser'), false);
      return true;
    }
  );
});

test('proxyFetch routes plain HTTP requests, blocks default redirects, and cleans up aborted transfers', async (t) => {
  enableRemoteOutboundForTest(t);
  const seenRequests = [];
  const httpProxy = http.createServer((req, res) => {
    seenRequests.push({ url: req.url, auth: req.headers['proxy-authorization'] });
    if (req.url === 'http://example.com/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial-');
      // keep open until client aborts
      return;
    }
    if (req.url === 'http://example.com/redir') {
      res.writeHead(302, { Location: 'http://example.com/next' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const addr = await listenServer(httpProxy);
  t.after(() => closeServer(httpProxy));

  const pf = createProxyFetch({
    env: { HTTP_PROXY: `http://u1:p1@127.0.0.1:${addr.port}` },
  });

  const okRes = await pf('http://example.com/hello');
  assert.deepEqual(await okRes.json(), { ok: true });
  assert.equal(seenRequests[0].url, 'http://example.com/hello');
  assert.equal(seenRequests[0].auth, `Basic ${Buffer.from('u1:p1').toString('base64')}`);

  await assert.rejects(() => pf('http://example.com/redir'), /Redirect blocked \(HTTP 302\)/);

  const ac = new AbortController();
  const slowRes = await pf('http://example.com/slow', { signal: ac.signal });
  const reader = slowRes.body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString('utf8'), 'partial-');
  ac.abort();
  await assert.rejects(() => reader.read());
});

test('dlc-zip safeTrustedFetch fails closed offline with remote_dlc_disabled_offline even when proxy & remote outbound are configured', async (t) => {
  enableRemoteOutboundForTest(t);
  let connectAttempts = 0;
  const proxyServer = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxyServer.on('connect', (_req, clientSocket) => {
    connectAttempts += 1;
    clientSocket.destroy();
  });
  const proxyAddr = await listenServer(proxyServer);
  t.after(() => closeServer(proxyServer));

  const proxyOpts = {
    env: { HTTPS_PROXY: `http://127.0.0.1:${proxyAddr.port}` },
    platform: 'linux',
    thoughtConfigFile: path.join(os.tmpdir(), 'nonexistent-thought-cfg.json'),
  };

  await assert.rejects(() => safeTrustedFetch('https://rmvdesi.github.io/obsidian-prism/dlc/pack.zip', proxyOpts), /remote_dlc_disabled_offline/);
  await assert.rejects(() => safeTrustedFetch('https://evil.example.com/pack.zip', proxyOpts), /remote_dlc_disabled_offline/);
  assert.equal(connectAttempts, 0, 'safeTrustedFetch must never open any network connection offline');
});
