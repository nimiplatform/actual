import { afterEach, describe, expect, it, vi } from 'vitest';

const { startBrowserBackend } = vi.hoisted(() => ({
  startBrowserBackend: vi.fn(),
}));

vi.mock('@actual-app/core/platform/client/browser-preload', () => ({
  resolveStorageBackend: () => 'opfs',
  startBrowserBackend,
}));

describe('budget worker asset base', () => {
  const originalActual = global.Actual;
  const originalLocation = window.location.href;

  afterEach(() => {
    global.Actual = originalActual;
    window.history.replaceState(null, '', originalLocation);
    vi.unstubAllEnvs();
    vi.resetModules();
    startBrowserBackend.mockClear();
  });

  it.each([
    ['/_releases/26.12.1/', '/', '/budget/report', '/_releases/26.12.1'],
    ['', './', '/app/index.html', '/app'],
    ['', '/', '/budget/report', ''],
    ['', '/self-hosted/', '/self-hosted/budget', '/self-hosted'],
  ])(
    'uses release %s or Vite base %s at %s',
    async (release, base, page, expected) => {
      window.history.replaceState(null, '', page);
      vi.stubEnv('ACTUAL_RUNTIME_BASE', release);
      vi.stubEnv('BASE_URL', base);
      await import('../browser-preload.js');
      expect(startBrowserBackend).toHaveBeenCalledWith(
        expect.objectContaining({
          initPayload: expect.objectContaining({
            publicUrl: window.location.origin + expected,
          }),
        }),
      );
    },
  );
});
