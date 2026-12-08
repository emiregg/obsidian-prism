import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DLC_CATALOG_SCHEMA_VERSION,
  buildPeriodic3dZip,
  buildWallpaperSceneEngineZip,
} from '../scripts/build-dlc-pack.mjs';
import { DLC_MANIFEST_URL, getDlcState } from '../src/dlc/dlc-manager.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTmpDir(prefix = 'prism-dlc-build-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

test('build-dlc-pack: packing periodic-3d and wallpaper-scene-engine into the same outDir auto-merges dual-pack manifest.json cleanly in both orders', async (t) => {
  const tmp = makeTmpDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeExe = path.join(tmp, 'obsidian-prism-wgc-bridge.exe');
  fs.writeFileSync(fakeExe, Buffer.from('MZ-DUAL-PACK-MERGE-TEST-V110'));

  // Order 1: Pack A (periodic-keyboard-3d) -> Pack B (wallpaper-scene-engine)
  const out1 = path.join(tmp, 'out-a-then-b');
  const resA1 = buildPeriodic3dZip({ rootDir: ROOT_DIR, outDir: out1 });
  assert.equal(resA1.ok, true);
  assert.equal(resA1.schemaVersion, DLC_CATALOG_SCHEMA_VERSION);
  assert.equal(resA1.packs.length, 1);

  const resB1 = buildWallpaperSceneEngineZip({
    exePath: fakeExe,
    rootDir: ROOT_DIR,
    outDir: out1,
    releaseTag: 'v1.0.9-beta.5',
    allowUnregisteredDevExe: true,
  });
  assert.equal(resB1.ok, true);
  assert.equal(resB1.manifestPath, path.join(out1, 'manifest.json'));

  const merged1 = JSON.parse(fs.readFileSync(path.join(out1, 'manifest.json'), 'utf8'));
  assert.equal(merged1.schemaVersion, 1);
  assert.deepEqual(merged1.packs.map((p) => p.id), ['periodic-keyboard-3d', 'wallpaper-scene-engine']);

  const packA = merged1.packs[0];
  const packB = merged1.packs[1];
  assert.equal(packA.sha256, sha256(fs.readFileSync(resA1.zipPath)));
  assert.equal(packA.bytes, fs.statSync(resA1.zipPath).size);
  assert.equal(packA.sizeBytes, packA.bytes);
  assert.ok(Array.isArray(packA.entries) && packA.entries.length === packA.files.length + 1);

  assert.equal(packB.sha256, sha256(fs.readFileSync(resB1.zipPath)));
  assert.equal(packB.bytes, fs.statSync(resB1.zipPath).size);
  assert.equal(packB.sizeBytes, packB.bytes);
  assert.deepEqual(packB.files, ['bin/obsidian-prism-wgc-bridge.exe']);
  assert.ok(Array.isArray(packB.entries) && packB.entries.length === 2);

  // Hardened offline fork: DLC_MANIFEST_URL is empty and getDlcState never fetches remote catalog
  assert.equal(DLC_MANIFEST_URL, '');
  let remoteCalls = 0;
  const state = await getDlcState({
    baseDir: path.join(tmp, 'dlc-state-check'),
    fetchFn: async () => {
      remoteCalls += 1;
      throw new Error('must not fetch remote catalog offline');
    },
  });
  assert.equal(remoteCalls, 0);
  assert.equal(state.remoteFetched, false);
  assert.equal(state.packs.some((p) => p.id === 'periodic-keyboard-3d'), true);
  assert.equal(state.packs.some((p) => p.id === 'wallpaper-scene-engine'), true);

  // Order 2: Pack B -> Pack A produces identical deterministic canonical order
  const out2 = path.join(tmp, 'out-b-then-a');
  buildWallpaperSceneEngineZip({
    exePath: fakeExe,
    rootDir: ROOT_DIR,
    outDir: out2,
    releaseTag: 'v1.0.9-beta.5',
    allowUnregisteredDevExe: true,
  });
  buildPeriodic3dZip({ rootDir: ROOT_DIR, outDir: out2 });
  const merged2 = JSON.parse(fs.readFileSync(path.join(out2, 'manifest.json'), 'utf8'));
  assert.deepEqual(merged2.packs.map((p) => p.id), ['periodic-keyboard-3d', 'wallpaper-scene-engine']);
  assert.equal(merged2.packs[0].sha256, packA.sha256);
  assert.equal(merged2.packs[1].sha256, packB.sha256);

  // Repacking Pack A updates Pack A while preserving Pack B
  const resAUpdated = buildPeriodic3dZip({ rootDir: ROOT_DIR, outDir: out1 });
  assert.equal(resAUpdated.packs.length, 2);
  assert.equal(resAUpdated.packs[1].sha256, packB.sha256);
});

test('build-dlc-pack: validates existing manifest entries & on-disk ZIPs, supports --merge-manifest and --no-merge, and verifies CLI aliases', (t) => {
  const tmp = makeTmpDir('prism-dlc-merge-guard-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeExe = path.join(tmp, 'obsidian-prism-wgc-bridge.exe');
  fs.writeFileSync(fakeExe, Buffer.from('MZ-MERGE-GUARD-EXE-V110'));

  // 1) Tampered local ZIP in outDir causes merge validation to fail closed
  const tamperedDir = path.join(tmp, 'tampered');
  const firstA = buildPeriodic3dZip({ rootDir: ROOT_DIR, outDir: tamperedDir });
  fs.writeFileSync(firstA.zipPath, Buffer.from('corrupted-zip-bytes'));
  assert.throws(
    () => buildWallpaperSceneEngineZip({
      exePath: fakeExe,
      rootDir: ROOT_DIR,
      outDir: tamperedDir,
      allowUnregisteredDevExe: true,
    }),
    /existing_pack_size_mismatch|existing_pack_sha256_mismatch/
  );

  // 2) Corrupt existing manifest.json entry fails closed
  const badMetaDir = path.join(tmp, 'bad-meta');
  fs.mkdirSync(badMetaDir, { recursive: true });
  fs.writeFileSync(
    path.join(badMetaDir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      packs: [{
        id: 'periodic-keyboard-3d',
        kind: 'ui-addon',
        version: 'not-semver',
        minPrismVersion: '1.0.9',
        license: 'GPL-3.0-only',
        url: 'https://rmvdesi.github.io/obsidian-prism/dlc/periodic-keyboard-3d-v1.1.0.zip',
        sha256: 'bad',
        sizeBytes: 100,
        files: ['periodic-picker.js'],
      }],
    })
  );
  assert.throws(
    () => buildWallpaperSceneEngineZip({
      exePath: fakeExe,
      rootDir: ROOT_DIR,
      outDir: badMetaDir,
      allowUnregisteredDevExe: true,
    }),
    /invalid_existing_dlc_pack/
  );

  // 3) --no-merge overwrites malformed or previous manifest with single pack
  const noMergeOut = execFileSync(process.execPath, [
    path.join(ROOT_DIR, 'scripts', 'build-dlc-pack.mjs'),
    '--pack', 'we-scene',
    '--exe', fakeExe,
    '--out-dir', badMetaDir,
    '--allow-unregistered-dev-exe',
    '--no-merge',
  ], { encoding: 'utf8' });
  const parsedNoMerge = JSON.parse(noMergeOut.trim());
  assert.equal(parsedNoMerge.ok, true);
  assert.equal(parsedNoMerge.packs.length, 1);
  assert.equal(parsedNoMerge.packs[0].id, 'wallpaper-scene-engine');

  // 4) --merge-manifest merges external manifest into a clean outDir without requiring remote zip on disk
  const extDir = path.join(tmp, 'external');
  const extBuilt = buildPeriodic3dZip({ rootDir: ROOT_DIR, outDir: extDir });
  const mergeOnlyOut = path.join(tmp, 'merge-only');
  const cliMergeOut = execFileSync(process.execPath, [
    path.join(ROOT_DIR, 'scripts', 'build-dlc-pack.mjs'),
    '--pack', 'wallpaper-scene-engine',
    '--exe', fakeExe,
    '--out-dir', mergeOnlyOut,
    '--merge-manifest', extBuilt.manifestPath,
    '--allow-unregistered-dev-exe',
  ], { encoding: 'utf8' });
  const parsedMerge = JSON.parse(cliMergeOut.trim());
  assert.equal(parsedMerge.ok, true);
  assert.deepEqual(parsedMerge.packs.map((p) => p.id), ['periodic-keyboard-3d', 'wallpaper-scene-engine']);

  // Missing explicit --merge-manifest fails closed
  assert.throws(
    () => buildPeriodic3dZip({ rootDir: ROOT_DIR, outDir: mergeOnlyOut, mergeManifestPath: path.join(tmp, 'does-not-exist.json') }),
    /missing_merge_manifest/
  );
});
