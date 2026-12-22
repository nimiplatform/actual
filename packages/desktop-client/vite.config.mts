import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';

import {
  defaultDbPath,
  migrationsDir,
  sqlWasmPath,
} from '@actual-app/core/default-filesystem';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';
import babel from '@rolldown/plugin-babel';
import inject from '@rollup/plugin-inject';
import basicSsl from '@vitejs/plugin-basic-ssl';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import type { PreRenderedAsset } from 'rolldown';
import { visualizer } from 'rollup-plugin-visualizer';
/// <reference types="vitest" />
import { build, defineConfig, loadEnv } from 'vite';
import type { Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Compile every workspace package that ships React components. Workspace
// imports resolve to their real paths under packages/<name>/src, so any
// current or future package flowing through this build is picked up
// automatically. Third-party code is never compiled: the babel plugin's
// default exclude (node_modules) still applies alongside this include.
const reactCompilerInclude =
  /[\\/]packages[\\/][^\\/]+[\\/]src[\\/].*\.[jt]sx?(?:$|\?)/;

const addWatchers = (): Plugin => ({
  name: 'add-watchers',
  configureServer(server) {
    server.watcher
      .add([
        path.resolve(__dirname, '../loot-core/lib-dist/electron/*.js'),
        path.resolve(__dirname, '../loot-core/lib-dist/browser/*.js'),
      ])
      .on('all', function () {
        for (const wsc of server.ws.clients) {
          wsc.send(JSON.stringify({ type: 'static-changed' }));
        }
      });
  },
});

const injectPlugin = (options?: Parameters<typeof inject>[0]): Plugin => {
  // Rollup plugins are currently slightly API-incompatible with Rolldown plugins, but not in a way that prevents them from working here.
  return inject(options) as unknown as Plugin;
};

// Inject build shims using the inject plugin
const injectShims = (): Plugin[] => {
  const buildShims = path.resolve(__dirname, './src/build-shims.js');

  return [
    {
      enforce: 'post',
      apply: 'serve',
      ...injectPlugin({
        exclude: ['src/setupTests.ts'],
        global: [buildShims, 'global'],
      }),
    },
    {
      name: 'inject-build-global',
      enforce: 'post',
      apply: 'build',
      config: () => ({
        build: {
          rolldownOptions: {
            transform: {
              inject: {
                global: [buildShims, 'global'],
              },
            },
          },
        },
      }),
    },
  ];
};

// https://vitejs.dev/config/

const lootCoreRoot = path.resolve(__dirname, '../loot-core');
const lootCoreOutDir = path.resolve(lootCoreRoot, 'lib-dist/browser');
const lootCoreConfig = path.resolve(lootCoreRoot, 'vite.config.mts');
const publicDir = path.resolve(__dirname, 'public');
const publicDataDir = path.resolve(publicDir, 'data');
const publicKcabDir = path.resolve(publicDir, 'kcab');
const buildStatsDir = path.resolve(__dirname, 'build-stats');
const pluginsServiceDistDir = path.resolve(
  __dirname,
  '../plugins-service/dist',
);
const serviceWorkerDir = path.resolve(__dirname, 'service-worker');

const repoRoot = path.resolve(__dirname, '../..');

function readRootPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim()
      ? pkg.version.trim()
      : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// Resolve Vite CLI directly via Node so loot-core watch builds run cleanly
// under pnpm without depending on Yarn.
function resolveViteCli(): string {
  return path.resolve(repoRoot, 'node_modules/vite/bin/vite.js');
}

const WORKER_FILENAME_RE = /^kcab\.worker\.(.+)\.js$/;

async function extractWorkerHash(): Promise<string> {
  const files = await readdir(lootCoreOutDir);
  for (const f of files) {
    const match = f.match(WORKER_FILENAME_RE);
    if (match) return match[1];
  }
  throw new Error(
    `loot-core worker build produced no hashed output at ${lootCoreOutDir}`,
  );
}

// Serve loot-core worker assets with correct content types so the browser can
// stream-compile the sql.js wasm module.
const CONTENT_TYPES: Record<string, string> = {
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
};

async function stagePluginsService(): Promise<void> {
  await rm(serviceWorkerDir, { recursive: true, force: true });
  await cp(pluginsServiceDistDir, serviceWorkerDir, { recursive: true });
}

// Extensions of data files served to the backend worker. Keep in sync
// with the workbox `globPatterns` below so every listed file is precached.
const DATA_FILE_EXTENSIONS = new Set(['.sql', '.js', '.sqlite']);

async function stagePublicData(): Promise<void> {
  const migrationsDest = path.resolve(publicDataDir, 'migrations');
  await mkdir(publicDataDir, { recursive: true });
  await rm(migrationsDest, { recursive: true, force: true });
  await Promise.all([
    cp(migrationsDir, migrationsDest, { recursive: true }),
    cp(defaultDbPath, path.resolve(publicDataDir, 'default-db.sqlite')),
    cp(sqlWasmPath, path.resolve(publicDir, 'sql-wasm.wasm')),
  ]);

  const entries = await readdir(publicDataDir, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries
    .filter(e => e.isFile())
    .map(e =>
      path
        .relative(publicDataDir, path.join(e.parentPath, e.name))
        .replaceAll(path.sep, '/'),
    )
    // Only list files the backend needs and the workbox precache globs
    // cover; anything else fails to load offline and breaks startup.
    .filter(file => !file.split('/').some(part => part.startsWith('.')))
    .filter(file => DATA_FILE_EXTENSIONS.has(path.extname(file)))
    .sort();
  await writeFile(
    path.resolve(publicDir, 'data-file-index.txt'),
    files.join('\n') + '\n',
  );
}

const lootCoreBackend = (releasePrefix: string): Plugin => ({
  name: 'loot-core-backend',
  async configureServer(server) {
    // Ensure kcab.worker.dev.js and sqlite3.wasm exist before the first
    // browser request arrives, then keep watching for incremental changes.
    await build({
      configFile: lootCoreConfig,
      mode: 'development',
      root: lootCoreRoot,
    });
    const child: ChildProcess = spawn(
      process.execPath,
      [
        resolveViteCli(),
        'build',
        '--config',
        lootCoreConfig,
        '--mode',
        'development',
        '--watch',
      ],
      { cwd: lootCoreRoot, stdio: 'inherit' },
    );
    child.on('error', err => {
      server.config.logger.error(
        `loot-core backend failed to spawn: ${err.message}`,
      );
    });
    const cleanup = () => {
      if (!child.killed) child.kill('SIGTERM');
    };
    server.httpServer?.once('close', cleanup);
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
    process.once('exit', cleanup);

    server.middlewares.use('/kcab', (req, res, next) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const filePath = path.join(lootCoreOutDir, url.pathname);
      if (!filePath.startsWith(lootCoreOutDir + path.sep)) return next();
      const stream = createReadStream(filePath);
      stream
        .on('open', () => {
          res.setHeader(
            'Content-Type',
            CONTENT_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
          );
          stream.pipe(res);
        })
        .on('error', () => next());
    });
  },
  writeBundle: {
    order: 'pre',
    async handler({ dir }) {
      if (!releasePrefix) return;
      if (!dir) throw new Error('Hosted Web requires an output directory.');
      const target = path.join(dir, releasePrefix);
      await mkdir(target, { recursive: true });
      // The worker, SQLite engines and indexed database files share one base.
      for (const name of [
        'kcab',
        'sql-wasm.wasm',
        'data-file-index.txt',
        'data',
      ]) {
        await rename(path.join(dir, name), path.join(target, name));
      }
    },
  },
  async closeBundle() {
    await mkdir(buildStatsDir, { recursive: true });
    try {
      await rename(
        path.resolve(__dirname, 'build/kcab/stats.json'),
        path.resolve(buildStatsDir, 'loot-core-stats.json'),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  },
});

const pluginsServiceAssets = (): Plugin => ({
  name: 'plugins-service-assets',
  configureServer(server) {
    server.middlewares.use('/service-worker', (req, res, next) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const filePath = path.join(pluginsServiceDistDir, url.pathname);
      if (!filePath.startsWith(pluginsServiceDistDir + path.sep)) return next();
      const stream = createReadStream(filePath);
      stream
        .on('open', () => {
          res.setHeader(
            'Content-Type',
            CONTENT_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
          );
          stream.pipe(res);
        })
        .on('error', () => next());
    });
  },
});

export default defineConfig(async ({ mode, command }) => {
  const env = loadEnv(mode, __dirname, '');
  const isVitest = process.env.VITEST === 'true';
  const isWebRelease = mode === 'web-release';
  const isWebCarrier =
    mode === 'nimi-web' ||
    mode === 'web' ||
    isWebRelease ||
    process.env.NIMI_APP_CARRIER === 'web';
  const isNimiMode =
    isWebCarrier ||
    mode === 'nimi-desktop' ||
    Boolean(process.env.NIMI_APP_CARRIER);
  const releaseVersion =
    process.env.NIMI_WEB_VERSION?.trim() || readRootPackageVersion();
  const releasePrefix = isWebRelease ? `_releases/${releaseVersion}` : '';
  const assetPrefix = isWebRelease ? `${releasePrefix}/assets` : 'static';
  const devHeaders = isNimiMode
    ? undefined
    : {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      };

  // Forward Netlify env variables
  if (process.env.REVIEW_ID) {
    process.env.REACT_APP_REVIEW_ID = process.env.REVIEW_ID;
    process.env.REACT_APP_BRANCH = process.env.BRANCH;
  }

  // Netlify sets COMMIT_REF; GitHub Actions sets GITHUB_SHA (e.g. the
  // Docker/npm nightly builds). Forward whichever is present so edge/nightly
  // builds can show which commit they were built from. Release builds run in
  // GitHub Actions on a version tag and keep their plain version.
  const isTagBuild = process.env.GITHUB_REF_TYPE === 'tag';
  const commitRef = process.env.COMMIT_REF || process.env.GITHUB_SHA;
  if (commitRef && !isTagBuild) {
    process.env.REACT_APP_COMMIT_REF = commitRef;
  }

  // Electron packaging (--mode=desktop) bundles loot-core directly, so skip
  // all browser-only staging there.
  if (mode !== 'desktop') {
    if (command === 'build') {
      const stageKcab = build({
        configFile: lootCoreConfig,
        mode: 'production',
        root: lootCoreRoot,
      }).then(async () => {
        const hash = await extractWorkerHash();
        await rm(publicKcabDir, { recursive: true, force: true });
        await cp(lootCoreOutDir, publicKcabDir, { recursive: true });
        return hash;
      });
      const [, , hash] = await Promise.all([
        stagePublicData(),
        stagePluginsService(),
        stageKcab,
      ]);
      process.env.REACT_APP_BACKEND_WORKER_HASH = hash;
    } else {
      await stagePublicData();
      process.env.REACT_APP_BACKEND_WORKER_HASH = 'dev';
    }
  }

  const browserOpen = isNimiMode
    ? false
    : env.BROWSER_OPEN
      ? `//${env.BROWSER_OPEN}`
      : true;

  const outDir = isNimiMode
    ? path.resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer')
    : mode === 'desktop'
      ? 'build-electron'
      : mode === 'mobile'
        ? 'build-mobile'
        : 'build';

  return {
    base: isWebRelease
      ? '/'
      : isNimiMode
        ? command === 'build'
          ? './'
          : '/'
        : '/',
    ...(isWebRelease
      ? {
          worker: {
            rolldownOptions: {
              output: {
                entryFileNames: `${assetPrefix}/js/[name].[hash].js`,
                chunkFileNames: `${assetPrefix}/js/[name].[hash].chunk.js`,
                assetFileNames: `${assetPrefix}/[name].[hash][extname]`,
              },
            },
          },
        }
      : {}),
    envPrefix: ['REACT_APP_', 'VITE_'],
    define: {
      'import.meta.env.VITE_NIMI_MODE': JSON.stringify(isNimiMode ? '1' : '0'),
      'import.meta.env.ACTUAL_RUNTIME_BASE': JSON.stringify(
        isWebRelease ? `/${releasePrefix}/` : '',
      ),
    },
    build: {
      minify: 'oxc',
      target: 'es2022',
      sourcemap: !isNimiMode,
      outDir,
      emptyOutDir: true,
      assetsDir: assetPrefix,
      manifest: !isNimiMode,
      assetsInlineLimit: 0,
      chunkSizeWarningLimit: 1500,
      rolldownOptions: {
        output: {
          // Users debug from raw stack traces, so compress and strip
          // whitespace but never mangle identifiers (overrides the
          // mangle: true that `minify: 'oxc'` implies).
          minify: {
            compress: true,
            mangle: false,
            codegen: true,
          },
          assetFileNames: (assetInfo: PreRenderedAsset) => {
            const info = assetInfo.name?.split('.') ?? [];
            let extType = info[info.length - 1];
            if (/png|jpe?g|svg|gif|tiff|bmp|ico/i.test(extType)) {
              extType = 'img';
            } else if (/woff|woff2/.test(extType)) {
              extType = 'media';
            }
            return `${assetPrefix}/${extType}/[name].[hash][extname]`;
          },
          chunkFileNames: `${assetPrefix}/js/[name].[hash].chunk.js`,
          entryFileNames: `${assetPrefix}/js/[name].[hash].js`,
        },
      },
    },
    server: {
      host: isNimiMode ? '127.0.0.1' : true,
      ...(devHeaders ? { headers: devHeaders } : {}),
      port: +env.PORT || (isNimiMode ? 4414 : 5173),
      open: isNimiMode
        ? false
        : env.BROWSER
          ? ['chrome', 'firefox', 'edge', 'browser', 'browserPrivate'].includes(
              env.BROWSER,
            )
          : browserOpen,
      watch: {
        disableGlobbing: false,
      },
    },
    resolve: {
      // The native mobile (Capacitor) apps get their own preload.
      ...(mode === 'mobile' && {
        conditions: ['mobile', 'module', 'browser', 'default'],
      }),
      // Only Actual's legacy Electron desktop mode uses electron-renderer;
      // browser and Nimi managed-web/web carriers run SQLite WASM in browser mode.
      ...(mode === 'desktop' && {
        conditions: ['electron-renderer', 'module', 'browser', 'default'],
      }),
      ...(isNimiMode && {
        conditions: ['module', 'browser', 'default'],
        alias: {
          '@actual-app/core/platform/client/connection': path.resolve(
            lootCoreRoot,
            'src/platform/client/connection/index.ts',
          ),
          '#platform/client/connection': path.resolve(
            lootCoreRoot,
            'src/platform/client/connection/index.ts',
          ),
        },
      }),
      tsconfigPaths: true,
    },
    plugins: [
      !isVitest &&
        nimiAppVitePlugin({
          root: repoRoot,
          ...(isWebRelease ? { release: true } : {}),
          ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
        }),
      // Nimi managed-web/web and legacy Electron desktop builds do not register a PWA Service Worker.
      mode === 'desktop' || isNimiMode
        ? undefined
        : VitePWA({
            registerType: 'prompt',
            // TODO:  The plugin worker build is currently disabled due to issues with offline support. Fix this
            // strategies: 'injectManifest',
            // srcDir: 'service-worker',
            // filename: 'plugin-sw.js',
            // manifest: {
            //   name: 'Actual',
            //   short_name: 'Actual',
            //   description: 'A local-first personal finance tool',
            //   theme_color: '#5c3dbb',
            //   background_color: '#5c3dbb',
            //   display: 'standalone',
            //   start_url: './',
            // },
            // injectManifest: {
            //   maximumFileSizeToCacheInBytes: 10 * 1024 * 1024, // 10MB
            //   swSrc: `service-worker/plugin-sw.js`,
            // },
            devOptions: {
              // Disabled: caches stale assets across reloads in dev. Plugin
              // code that explicitly needs a SW can register one itself.
              enabled: false,
              type: 'module',
            },
            workbox: {
              globPatterns: [
                '**/*.{js,css,html,txt,wasm,sql,sqlite,ico,png,woff2,webmanifest}',
              ],
              ignoreURLParametersMatching: [/^v$/],
              navigateFallback: '/index.html',
              maximumFileSizeToCacheInBytes: 10 * 1024 * 1024, // 10MB
              navigateFallbackDenylist: [
                // Lets the app load itself from the server instead of the
                // cache. See src/util/reloadFromServer.ts.
                /^\/\?reload-from-server$/,
                /^\/account\/.*$/,
                /^\/admin\/.*$/,
                /^\/secret\/.*$/,
                /^\/openid\/.*$/,
                /^\/plugins\/.*$/,
                /^\/kcab\/.*$/,
                /^\/plugin-data\/.*$/,
                /^\/enablebanking\/.*$/,
                // Auth-proxy callbacks (Cloudflare Access, oauth2-proxy,
                // Authentik) must reach the network to set their cookies.
                /^\/cdn-cgi\/.*$/,
                /^\/oauth2\/.*$/,
                /^\/outpost\.goauthentik\.io\/.*$/,
              ],
            },
          }),
      injectShims(),
      addWatchers(),
      mode === 'desktop' || isVitest
        ? undefined
        : lootCoreBackend(releasePrefix),
      mode === 'desktop' ? undefined : pluginsServiceAssets(),
      react(),
      babel({
        include: [reactCompilerInclude],
        // n.b. Must be a string to ensure plugin resolution order. See https://github.com/actualbudget/actual/pull/5853
        presets: [reactCompilerPreset()],
      }),
      !isNimiMode &&
        visualizer({
          template: 'raw-data',
          filename: 'build-stats/web-stats.json',
        }),
      !!env.HTTPS && basicSsl(),
    ],
    test: {
      include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
      environment: 'jsdom',
      globals: true,
      setupFiles: './src/setupTests.ts',
      testTimeout: 10000,
      onConsoleLog(log: string, type: 'stdout' | 'stderr'): boolean | void {
        // print only console.error
        return type === 'stderr';
      },
      maxWorkers: 2,
      reporters: process.env.CI
        ? [
            'default',
            [
              'junit',
              {
                outputFile: './test-results/junit.xml',
                suiteName: 'desktop-client',
              },
            ],
          ]
        : ['default'],
    },
  };
});
