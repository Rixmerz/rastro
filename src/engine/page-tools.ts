// WebMCP: tools a page declares for agents (`navigator.modelContext`). `view`
// lists them next to the elements, and calling one is an action like a click:
// numbered, summed up in one line and under the write guard. Every word in
// them was chosen by the page.

import type { Frame, Page } from 'playwright-core';
import { closest } from '../core/suggest.ts';
import { RastroError } from '../core/types.ts';
import { quote, sanitize } from '../format/text.ts';

export interface PageTool {
  name: string;
  description: string;
  /** `product: string, qty?: integer` */
  params: string;
  /** The page's own claims; shown, never trusted to relax anything. */
  readOnly: boolean;
  consequential: boolean;
}

const LIST_MS = 1000;
const MAX_LISTED = 20;
const MAX_PARAMS = 12;

function describeParams(schema: unknown): string {
  const { properties, required } = (schema ?? {}) as { properties?: Record<string, { type?: unknown; enum?: unknown }>; required?: unknown };
  if (typeof properties !== 'object' || properties === null) return '';
  const needed = new Set(Array.isArray(required) ? required : []);
  const names = Object.keys(properties);
  const shown = names.slice(0, MAX_PARAMS).map((name) => {
    const { type, enum: values } = properties[name] ?? {};
    const kind = Array.isArray(values) ? values.slice(0, 6).map((v) => JSON.stringify(v)).join('|') : typeof type === 'string' ? type : 'any';
    return `${sanitize(name, 40)}${needed.has(name) ? '' : '?'}: ${sanitize(kind, 60)}`;
  });
  return shown.join(', ') + (names.length > MAX_PARAMS ? `, …${String(names.length - MAX_PARAMS)} more` : '');
}

/** The tools of the page and its frames. Empty when the browser has no WebMCP:
 * most pages declare nothing, and that is not an error. */
export async function listPageTools(page: Page): Promise<{ tool: PageTool; frame: Frame }[]> {
  const perFrame = await Promise.all(
    page.frames().map(async (frame) => {
      const tools = await frame.webmcp.tools({ timeout: LIST_MS }).catch(() => []);
      return tools.map((t) => ({
        frame,
        tool: {
          name: t.name,
          description: t.description,
          params: describeParams(t.inputSchema),
          readOnly: t.annotations?.readOnly === true,
          consequential: t.annotations?.consequential === true,
        },
      }));
    }),
  );
  return perFrame.flat();
}

export function formatPageTools(tools: PageTool[]): string {
  if (tools.length === 0) return '';
  const lines = tools.slice(0, MAX_LISTED).map((t) => {
    const flags = [t.readOnly ? 'says it only reads' : '', t.consequential ? 'consequential' : ''].filter(Boolean).join(', ');
    return `  ${sanitize(t.name, 80)}(${t.params}) ${quote(t.description, 120)}${flags ? ` [${flags}]` : ''}`;
  });
  if (tools.length > MAX_LISTED) lines.push(`  …${String(tools.length - MAX_LISTED)} more`);
  return ['tools this page offers (page-tool):', ...lines].join('\n');
}

/** The frame that offers the tool; throws, with the likely name, when none does. */
export async function findPageTool(page: Page, name: string): Promise<Frame> {
  const tools = await listPageTools(page);
  const found = tools.find((t) => t.tool.name === name);
  if (found === undefined) {
    const near = closest(name, tools.map((t) => t.tool.name));
    throw new RastroError(
      tools.length === 0 ? 'this page offers no tools' : `this page offers no tool "${sanitize(name, 80)}"${near !== undefined ? `, did you mean ${sanitize(near, 80)}?` : ''}`,
      'rastro view lists the ones it has',
      'usage',
    );
  }
  return found.frame;
}

/** What the tool answered as text: MCP content when it has that shape. */
export function answerText(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (Array.isArray(content)) {
    const texts = content.map((c: { type?: unknown; text?: unknown }) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : `[${sanitize(String(c?.type), 20)}]`));
    if (texts.length > 0) return texts.join('\n');
  }
  return typeof result === 'string' ? result : (JSON.stringify(result) ?? '');
}
