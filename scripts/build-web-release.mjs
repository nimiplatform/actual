import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { packHostedWeb } from '@nimiplatform/app-tools/web/release';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const pluginsServiceDir = path.join(repoRoot, 'packages', 'plugins-service');
const desktopClientDir = path.join(repoRoot, 'packages', 'desktop-client');
const outDir = path.join(repoRoot, 'dist-web');

const archiveEnv = process.env.NIMI_WEB_ARCHIVE?.trim() || '';
const archivePath = archiveEnv ? path.resolve(repoRoot, archiveEnv) : '';

function resolvePackageBin(fromPkgJson, pkgName, binName) {
  const req = createRequire(fromPkgJson);
  const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const rel =
    typeof pkgJson.bin === 'string' ? pkgJson.bin : pkgJson.bin?.[binName];
  if (!rel) {
    throw new Error(
      `Unable to resolve "${binName}" CLI entry from ${pkgName}/package.json.`,
    );
  }
  return path.resolve(path.dirname(pkgJsonPath), rel);
}

const pluginsViteEntry = resolvePackageBin(
  path.join(pluginsServiceDir, 'package.json'),
  'vite',
  'vite',
);
const clientViteEntry = resolvePackageBin(
  path.join(desktopClientDir, 'package.json'),
  'vite',
  'vite',
);

// Defer archive packing until after SPA hygiene cleanup and SQLite/WASM asset checks.
const buildEnv = {
  ...process.env,
  NODE_ENV: 'production',
  NIMI_APP_CARRIER: 'web',
};
delete buildEnv.NIMI_WEB_ARCHIVE;

const pluginsResult = spawnSync(process.execPath, [pluginsViteEntry, 'build'], {
  cwd: pluginsServiceDir,
  env: buildEnv,
  stdio: 'inherit',
});

if (pluginsResult.error) {
  throw pluginsResult.error;
}
if (pluginsResult.status !== 0) {
  process.exit(pluginsResult.status ?? 1);
}

const clientResult = spawnSync(
  process.execPath,
  [clientViteEntry, 'build', '--mode', 'web-release'],
  {
    cwd: desktopClientDir,
    env: buildEnv,
    stdio: 'inherit',
  },
);

if (clientResult.error) {
  throw clientResult.error;
}
if (clientResult.status !== 0) {
  process.exit(clientResult.status ?? 1);
}

// Defense-in-depth cleanup for files incompatible with Hosted Web SPA hosting.
for (const excludedPath of [
  '404.html',
  'service-worker.js',
  'sw.js',
  'registerSW.js',
  'manifest.webmanifest',
  '__nimi',
  '_headers',
  '_redirects',
]) {
  const fullPath = path.join(outDir, excludedPath);
  if (existsSync(fullPath)) {
    rmSync(fullPath, { recursive: true, force: true });
  }
}

const indexHtmlPath = path.join(outDir, 'index.html');
const manifestPath = path.join(outDir, 'nimi-web-bundle.json');
if (!existsSync(indexHtmlPath)) {
  throw new Error(`Hosted Web release build missing index.html in ${outDir}`);
}
if (!existsSync(manifestPath)) {
  throw new Error(
    `Hosted Web release build missing nimi-web-bundle.json in ${outDir}`,
  );
}

const bundleManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const bundleVersion = bundleManifest.version;
if (typeof bundleVersion !== 'string' || !bundleVersion.trim()) {
  throw new Error('nimi-web-bundle.json is missing a valid version.');
}
if (bundleManifest.format !== 'nimi.web-bundle/v1') {
  throw new Error(
    `Unexpected nimi-web-bundle.json format: ${String(bundleManifest.format)}`,
  );
}
if (bundleManifest.routing_mode !== 'spa') {
  throw new Error(
    `Expected nimi-web-bundle.json routing_mode "spa", found ${String(bundleManifest.routing_mode)}`,
  );
}

const releasePrefix = `_releases/${bundleVersion}/`;
const requiredPaths = [
  'assets',
  'app-icon.png',
  'data-file-index.txt',
  'data/default-db.sqlite',
  'data/migrations',
  'sql-wasm.wasm',
  'kcab/sqlite3.wasm',
];

for (const rel of requiredPaths) {
  if (!existsSync(path.join(outDir, releasePrefix, rel))) {
    throw new Error(
      `Hosted Web release build missing required runtime asset "${releasePrefix}${rel}" in ${outDir}`,
    );
  }
}

const kcabDir = path.join(outDir, releasePrefix, 'kcab');
const kcabFiles = readdirSync(kcabDir);
if (!kcabFiles.some(name => /^kcab\.worker\..+\.js$/.test(name))) {
  throw new Error(
    `Hosted Web release build missing hashed loot-core worker bundle in ${kcabDir}`,
  );
}

function assertNoSourcemapsOrForbiddenEntries(dir, prefix = '') {
  for (const entry of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${entry}` : entry;
    const fullPath = path.join(dir, entry);
    const stat = statSync(fullPath);
    if (rel === '__nimi' || rel.startsWith('__nimi/')) {
      throw new Error(
        `Hosted Web release build contains forbidden path: ${rel}`,
      );
    }
    if (stat.isDirectory()) {
      assertNoSourcemapsOrForbiddenEntries(fullPath, rel);
      continue;
    }
    if (entry.endsWith('.map')) {
      throw new Error(`Hosted Web release build leaked sourcemap: ${rel}`);
    }
    if (
      /\.(?:[cm]?js|css|wasm)$/iu.test(entry) &&
      !rel.startsWith(releasePrefix)
    ) {
      throw new Error(`Hosted Web executable outside this release: ${rel}`);
    }
  }
}

assertNoSourcemapsOrForbiddenEntries(outDir);

if (archivePath) {
  mkdirSync(path.dirname(archivePath), { recursive: true });
  await packHostedWeb(outDir, archivePath, { root: repoRoot });
}
