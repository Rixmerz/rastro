// One row per kind of step, and per field a condition can have, each run three
// ways against the same page: `flow run`, the exported Playwright spec and
// `flow check`. A new kind without a row fails the first test.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { EngineCore } from '../src/engine/engine.ts';
import { flowToPlaywright } from '../src/flow/export-playwright.ts';
import { parseFlow, STEP_KINDS, type StepKind } from '../src/flow/format.ts';
import { startFlowsSite, type FlowsSite, type Received } from './fixtures/flows-site.ts';
import { runSpec } from './helpers/run-spec.ts';

let home: string;
let site: FlowsSite;
let engine: EngineCore;
let seq = 0;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-steps-'));
  mkdirSync(join(home, 'files'));
  writeFileSync(join(home, 'files', 'a.txt'), 'a');
  process.env.RASTRO_HOME = home;
  site = await startFlowsSite();
  engine = await EngineCore.create('steps');
  await engine.open({ allowWrite: ['127.0.0.1'], allowUpload: [join(home, 'files')], timeoutMs: 3000 });
});

afterAll(async () => {
  await engine.shutdown();
  await site.close();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  site.clear();
});

const said = (writes: Received[]): string[] => writes.map((w) => `${w.path}${Object.keys(w.body).length > 0 ? ` ${Object.values(w.body).join(',')}` : ''}`);

interface Row {
  /** Page the step runs on; the step comes after the `open`. */
  page?: string;
  steps: string;
  /** What the server gets. */
  sends?: string[];
  /** What the run hands back. */
  outputs?: Record<string, unknown>;
}

// Typed by the kinds: a missing row does not compile either.
const ROWS: Record<StepKind, Row> = {
  open: { steps: `- open: "{{site}}/submit"\n- click: { role: button, name: Publish }`, sends: ['/submit '] },
  goto: { steps: `- goto: "{{site}}/submit"\n- click: { role: button, name: Publish }`, sends: ['/submit '] },
  back: { steps: '- goto: "{{site}}/home"\n- back: true\n  expect: { url: /widgets }\n- click: { role: button, name: Press }', sends: ['/w/click'] },
  forward: { steps: '- goto: "{{site}}/home"\n- back: true\n- forward: true\n  expect: { url: /home }\n- assert: { text: Welcome }' },
  reload: { steps: '- fill: { label: Name }\n  value: gone\n- reload: true\n- press: Enter\n  target: { label: Name }', sends: ['/w/enter '] },
  click: { steps: '- click: { role: button, name: Press }\n  expect: { requests: ["POST /w/click 2xx"] }', sends: ['/w/click'] },
  dblclick: { steps: '- dblclick: { role: button, name: Press }\n  expect: { requests: ["POST /w/dblclick 2xx"] }', sends: ['/w/click', '/w/click', '/w/dblclick'] },
  hover: { steps: '- hover: { text: Hover here }\n  expect: { requests: ["POST /w/hover 2xx"] }', sends: ['/w/hover'] },
  check: { steps: '- check: { label: Plain }\n- check: { label: Styled }', sends: ['/w/check true', '/w/check2 true'] },
  uncheck: { steps: '- check: { label: Styled }\n- uncheck: { label: Styled }', sends: ['/w/check2 true', '/w/check2 false'] },
  fill: { steps: '- fill: { label: Name }\n  value: "Mr {{who}}"\n- press: Enter\n  target: { label: Name }', sends: ['/w/enter Mr Ann', '/w/name Mr Ann'] },
  type: { steps: '- type: { label: Name }\n  value: "{{who}}"\n- press: Enter\n  target: { label: Name }', sends: ['/w/enter Ann', '/w/name Ann'] },
  select: { steps: '- select: { label: Colour }\n  value: blue', sends: ['/w/select blue'] },
  upload: { steps: '- upload: { label: File }\n  value: "{{file}}"', sends: ['/w/file a.txt'] },
  press: { steps: '- fill: { label: Name }\n  value: x\n- press: Enter', sends: ['/w/enter x', '/w/name x'] },
  wait: { page: '/items', steps: '- wait: { text: 2 items }\n- wait: { url: /item* }\n- wait: { ms: 10 }' },
  assert: { steps: '- click: { role: button, name: Press }\n- assert: { text: Widgets, url: /widgets, request: POST /w/click 200 }', sends: ['/w/click'] },
  if: { steps: '- if: { text: Widgets, url: "/wid*" }\n  then:\n    - click: { role: button, name: Press }\n  else:\n    - goto: "{{site}}/home"', sends: ['/w/click'] },
  read: { page: '/home', steps: '- read: { target: { role: heading, name: Welcome } }\n  as: title', outputs: { title: 'Welcome' } },
  capture: { page: '/items', steps: '- capture: { request: "GET /api/items?op=* 200", json: "items", fields: { n: name } }\n  as: names', outputs: { names: [{ n: 'one' }, { n: 'two' }] } },
};

const params = (): Record<string, string> => ({ site: site.origin, who: 'Ann', file: join(home, 'files', 'a.txt') });

function flowText(row: Row): string {
  return `name: row\nsteps:\n- open: "{{site}}${row.page ?? '/widgets'}"\n${row.steps}\n`;
}

async function runText(text: string): Promise<{ ok: boolean; text: string; outputs?: Record<string, unknown> }> {
  const file = join(home, `row-${++seq}.yaml`);
  writeFileSync(file, text);
  const used = Object.fromEntries(Object.entries(params()).filter(([k]) => text.includes(`{{${k}}}`)));
  const result = await engine.flowRun({ file, params: used });
  return { text: result.text, ...(result.data as { ok: boolean; outputs?: Record<string, unknown> }) };
}

test('every kind of step has a row', () => {
  expect(Object.keys(ROWS).sort()).toEqual([...STEP_KINDS].sort());
  for (const [kind, row] of Object.entries(ROWS)) expect(row.steps, `the row of ${kind} does not use it`).toMatch(new RegExp(`^\\s*- ${kind}: `, 'm'));
});

describe.each(Object.entries(ROWS))('%s', (_kind, row) => {
  test('flow run', async () => {
    const run = await runText(flowText(row));
    expect(run.ok, run.text).toBe(true);
    expect(said(site.writes())).toEqual(row.sends ?? []);
    if (row.outputs) expect(run.outputs).toEqual(row.outputs);
  });

  test('the exported Playwright spec', async () => {
    const code = flowToPlaywright(parseFlow(flowText(row)));
    // The output is a constant of the spec: print it to compare it.
    const outputs = Object.keys(row.outputs ?? {})[0];
    const shown = outputs === undefined ? code : code.replace(/\}\);\n$/, `  console.log('OUT ' + JSON.stringify(${outputs}));\n});\n`);
    const { ok, output } = await runSpec(home, shown, { SITE: site.origin, WHO: 'Ann', FILE: params()['file']! });
    expect(ok, `${output}\n${code}`).toBe(true);
    expect(said(site.writes())).toEqual(row.sends ?? []);
    if (outputs !== undefined) expect(JSON.parse(/OUT (.*)/.exec(output)![1]!)).toEqual(row.outputs![outputs]);
  });

  test('flow check finds nothing wrong and sends nothing', async () => {
    const file = join(home, `check-${++seq}.yaml`);
    const text = flowText(row);
    writeFileSync(file, text);
    const used = Object.fromEntries(Object.entries(params()).filter(([k]) => text.includes(`{{${k}}}`)));
    const check = await engine.flowCheck({ file, params: used });
    expect((check.data as { ok: boolean }).ok, check.text).toBe(true);
    expect(site.writes()).toEqual([]);
  });
});

// Each field on its own, false where the others are true: a condition that
// looks at one field only would let one of these through.
const FALSE_ONES: [string, string, string][] = [
  ['assert text', '- assert: { text: Nowhere, url: /widgets }', 'text «Nowhere» is not on the page'],
  ['assert text that is hidden', '- assert: { text: Hidden words }', 'text «Hidden words» is not on the page'],
  ['assert url', '- assert: { text: Widgets, url: /other }', 'expected url /other, got /widgets'],
  ['assert request', '- click: { role: button, name: Press }\n- assert: { text: Widgets, url: /widgets, request: POST /w/other 200 }', 'expected POST /w/other 200, got no matching request'],
  ['wait text', '- wait: { text: Nowhere }', 'text «Nowhere» is not on the page'],
  ['wait url', '- wait: { url: /other }', 'timed out waiting for url /other'],
  ['expect url', '- click: { role: button, name: Press }\n  expect: { url: /other }', 'expected url /other, got /widgets'],
  ['expect requests', '- click: { role: button, name: Press }\n  expect: { requests: ["POST /w/click 5xx"] }', 'expected POST /w/click 5xx, got 200'],
];

describe('a condition that does not hold', () => {
  test.each(FALSE_ONES)('%s', async (_name, steps, message) => {
    const text = flowText({ steps });
    const run = await runText(text);
    expect(run.ok).toBe(false);
    expect(run.text).toContain(message);
    const spec = await runSpec(home, flowToPlaywright(parseFlow(text)), { SITE: site.origin }, 1500);
    expect(spec.ok, spec.output).toBe(false);
  });

  test.each([
    ['text', '{ text: Nowhere, url: /widgets }'],
    ['url', '{ text: Widgets, url: /other }'],
    ['request', '{ text: Widgets, url: /widgets, request: POST /w/other 200 }'],
  ])('if with a false %s takes the else', async (_name, condition) => {
    const text = flowText({ steps: `- if: ${condition}\n  then:\n    - goto: "{{site}}/home"\n  else:\n    - click: { role: button, name: Press }` });
    const run = await runText(text);
    expect(run.ok, run.text).toBe(true);
    expect(said(site.writes())).toEqual(['/w/click']);
    site.clear();
    const spec = await runSpec(home, flowToPlaywright(parseFlow(text)), { SITE: site.origin });
    expect(spec.ok, spec.output).toBe(true);
    expect(said(site.writes())).toEqual(['/w/click']);
  });

  test('params are filled in everywhere a step takes text', async () => {
    const text = `name: everywhere
params: { place: {}, word: {}, site: {}, class: {}, "test": {}, process: {}, path: {} }
steps:
- open: "{{site}}/{{place}}"
- wait: { text: "{{word}}", url: "/{{place}}" }
- assert: { text: "{{word}}", url: "/{{place}}" }
- if: { text: "{{word}}" }
  then:
    - click: { role: button, name: "{{class}}" }
      expect: { requests: ["POST /{{path}}/click 2xx"] }
    - fill: { label: "{{test}}" }
      value: "{{process}}\`\${1}"
    - press: Enter
`;
    const file = join(home, `row-${++seq}.yaml`);
    writeFileSync(file, text);
    const values = { site: site.origin, place: 'widgets', word: 'Widgets', class: 'Press', test: 'Name', process: 'v', path: 'w' };
    const sent = ['/w/click', '/w/enter v`${1}', '/w/name v`${1}'];
    const run = await engine.flowRun({ file, params: values });
    expect((run.data as { ok: boolean }).ok, run.text).toBe(true);
    expect(said(site.writes())).toEqual(sent);

    site.clear();
    const exported = await engine.flowExport({ file, format: 'playwright' });
    const code = readFileSync((exported.data as { file: string }).file, 'utf8');
    const { path, ...rest } = values;
    const env = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k.toUpperCase(), v]));
    const spec = await runSpec(home, code, { ...env, FLOW_PATH: path });
    expect(spec.ok, `${spec.output}\n${code}`).toBe(true);
    expect(said(site.writes())).toEqual(sent);

    const missing = await runSpec(home, code, env);
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain('set the environment variable FLOW_PATH');
  });
});
