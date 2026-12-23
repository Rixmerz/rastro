// What a coordinator and a worker session say to each other over the daemon's
// RPC. Kept apart from both sides so neither imports the other.

import type { FloodElement } from './state.ts';
import type { SiteHosts } from './hosts.ts';
import type { RobotsRule } from './robots.ts';

export interface StepParams {
  /** URL the state is reached from. */
  start: string;
  /** Element keys clicked from `start` to reach the state. */
  path: string[];
  /** Element to activate; absent for a plain visit. */
  key?: string;
  /** Hash of the state; when the page is already in it, reaching is skipped. */
  expect?: string;
  /** Fill a form's empty fields with neutral values before submitting it. */
  fill?: boolean;
  /** Per-action timeout, short: a flood moves on rather than wait. */
  timeoutMs?: number;
  /** The user asked for this element by name (`--include`), or for this page
   * (the start): it goes ahead whatever it looks like. */
  allow?: boolean;
  /** The user asked for a control on the way there. */
  allowPath?: boolean;
  /** Rules of origins met since the worker was opened. */
  robots?: Record<string, RobotsRule[]>;
  /** Press `key` with the network cut, to learn what it would send. */
  dry?: boolean;
  /** No step at all: say the coordinator lives, and hand over late requests. */
  keep?: boolean;
}

/** What a worker needs to know once, before its first step. */
export interface WorkerRules {
  hosts: SiteHosts;
  /** robots.txt per origin; an origin that is not here has no rules. */
  robots: Record<string, RobotsRule[]>;
  /** The page the user asked for: visited whatever its address says. */
  startUrl: string;
}

export type StateElement = Omit<FloodElement, 'ref'>;

export interface StateView {
  url: string;
  title: string;
  hash: string;
  /** First heading of the main region: tells apart two screens of an app that
   * never changes its URL and draws the same controls on both. */
  heading?: string;
  /** Links of menus nobody has opened (hover, `<details>`, off-canvas). */
  hidden?: { name: string; url: string }[];
  /** Links hidden outside any menu, not followed: they may be a trap. */
  concealed?: string[];
  /** The page has a visible password field. */
  login?: boolean;
  /** HTTP status of the document, when this step loaded it. */
  status?: number;
  /** Fragments that are plain anchors of this page (`#section-2`). */
  anchors?: string[];
  /** Structure alone, without the URL. */
  structure: string;
  elements: StateElement[];
}

export interface StepRequest {
  /** `r31`, in the worker session's trace. */
  id: string;
  action: number;
  phase: 'reach' | 'activate';
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  failed?: string;
  mimeType?: string;
  retryAfter?: string;
  /** A write the guard aborted: it never left the browser. */
  blocked?: boolean;
  /** Seen while this action ran, but nothing ties it to the click. */
  guess?: boolean;
  /** Masked body of a write (sent or blocked). */
  body?: string;
}

export interface StepResult {
  /** False when the path to the state no longer works. */
  reached: boolean;
  reachError?: string;
  /** Reaching was skipped because the page already was in the state. */
  reused: boolean;
  /** The page the element was looked up in (after reaching). */
  before: StateView;
  /** Set when an element was activated. */
  activated?: { action: number; kind: string; error?: string; denied?: string };
  after: StateView;
  /** The activation changed the URL (a navigation or a pushState). */
  navigated: boolean;
  requests: StepRequest[];
  /** captcha | 2fa | bot-block, from the activation or the reach. */
  blocked?: string;
  dialogs: string[];
  /** Pages the click opened in another tab. */
  popups?: string[];
  tabsOpened: number;
  downloads: string[];
  /** Navigations and calls the worker did not let out, and why. */
  refused?: { url: string; why: 'external' | 'robots' | 'danger'; detail?: string }[];
  /** `confirm()` was among the dialogs: the page itself calls this serious. */
  confirmed?: boolean;
  /** Requests of earlier actions that arrived after their step had answered. */
  late?: StepRequest[];
  /** Every action the step recorded, reach included. */
  actions: number[];
}

/** Cookies and storage handed from the seed session to the workers. */
export interface SeedState {
  cookies: {
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }[];
  origins: { origin: string; localStorage: { name: string; value: string }[]; sessionStorage?: { name: string; value: string }[]; indexedDB?: unknown[] }[];
  /** What the person's own page of this site looked like, to compare. */
  page?: { url: string; login: boolean };
}
