// Stands in for @playwright/test, which is not a dependency here: enough of
// `test` and `expect` to execute an exported spec with playwright-core.
import console from 'node:console';
import { createRequire } from 'node:module';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const { chromium } = createRequire(process.env.SHIM_RESOLVE_FROM)('playwright-core');
const TIMEOUT = Number(process.env.SHIM_TIMEOUT_MS ?? 5000);

async function until(what, check) {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`expected ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function expect(actual) {
  return {
    toBeVisible: () => until(`${actual} to be visible`, () => actual.isVisible()),
    toBeHidden: () => until(`${actual} to be hidden`, async () => !(await actual.isVisible())),
    toHaveURL: (re) => until(`url ${re}, got ${actual.url()}`, () => re.test(actual.url())),
  };
}
expect.poll = (fn) => ({ toBe: (wanted) => until(`${fn} to be ${wanted}`, async () => (await fn()) === wanted) });

let queue = Promise.resolve();
export function test(name, body) {
  queue = queue.then(async () => {
    const browser = await chromium.launch({ executablePath: process.env.SHIM_CHROMIUM });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(TIMEOUT);
      await body({ page });
      console.log(`passed ${name}`);
    } catch (err) {
      console.error(`failed ${name}: ${err.message}`);
      process.exitCode = 1;
    } finally {
      await browser.close();
    }
  });
}
