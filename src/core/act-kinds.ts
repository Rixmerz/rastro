// Names the CLI checks before calling the daemon. Apart from the engine's own
// modules so that a command does not load them to print its usage.

import type { RpcMethod } from './types.ts';

export const ACT_KINDS = ['click', 'dblclick', 'fill', 'clear', 'type', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll', 'upload', 'drag'] as const;
export type ActKind = (typeof ACT_KINDS)[number];

/** What `steps` may run. Nothing that opens, closes, exports or records. */
export const STEP_METHODS = ['act', 'fillForm', 'wait', 'view', 'read', 'detail', 'goto', 'back', 'forward', 'reload', 'tabs', 'screenshot'] as const satisfies readonly RpcMethod[];
