// What can be known before starting the browser, and what its failure means:
// no display to show a window on, no sandbox as root.

import { RastroError } from '../core/types.ts';

export function sandboxDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RASTRO_NO_SANDBOX === '1';
}

export const SANDBOX_WARNING = 'warning: the browser runs WITHOUT its sandbox (RASTRO_NO_SANDBOX=1): a malicious page that exploits it owns this machine user';

/** Asked before a running headless browser is closed to open a visible one. */
export function assertDisplay(headed: boolean, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  if (!headed || platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY) return;
  throw new RastroError('no display to show the browser on', 'use a desktop session, or run the command under xvfb-run');
}

/** Playwright answers with its whole launch log; this is the line that matters. */
export function explainLaunchError(err: unknown): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (/without --no-sandbox is not supported|No usable sandbox|sandboxing failed/i.test(message)) {
    const root = process.getuid?.() === 0;
    return new RastroError(
      root ? 'Chromium does not start as root with its sandbox on' : 'Chromium cannot start its sandbox on this machine',
      `${root ? 'run rastro as a normal user' : 'allow unprivileged user namespaces'}, or accept a browser without sandbox: RASTRO_NO_SANDBOX=1 (only for pages you trust, or in a throwaway container)`,
    );
  }
  if (/Missing X server|cannot open display|Failed to connect to Wayland/i.test(message)) {
    return new RastroError('the browser could not open a window: no usable display', 'use a desktop session, or run the command under xvfb-run');
  }
  return err;
}
