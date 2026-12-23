// Runs inside the page, in an isolated JavaScript world of its own: it sees
// the same document, and the page sees neither it nor the binding it reports
// to. Keep the function free of references to anything outside its own body —
// it is sent as source text (see src/engine/capture.ts), so any outer-scope
// binding (imports, module-level consts) would be undefined there.
//
// It listens for what a person does and reports each gesture with a durable
// locator bundle. Only events the browser itself made count (`isTrusted`): a
// page can dispatch any event it likes, and none of those is a gesture.

import type { LocatorBundle } from '../core/types.ts';
import type { DescribedElement } from '../perception/describe-element.ts';

export type GestureKind = 'click' | 'dblclick' | 'select' | 'check' | 'uncheck' | 'fill' | 'press' | 'upload';

export type CapturedEvent =
  | {
      kind: GestureKind;
      bundle: LocatorBundle;
      value?: string;
      /** The value is a credential and stayed in the page. */
      secret: boolean;
      /** `UIEvent.detail` of a click: which one of a quick series it is. */
      detail?: number;
      ts: number;
      /** Address of the page when it happened, before its effects. */
      url: string;
    }
  /** Something a flow has no step for, or that happened inside another site's frame. */
  | { kind: 'missed'; what: string; ts: number };

export const CAPTURE_BINDING = '__rastroGesture';

export function installRastroCapture(describe: (el: Element) => DescribedElement): void {
  const w = window as unknown as {
    __rastroCleanup?: () => void;
    __rastroFlush?: () => void;
    __rastroGesture?: (payload: string) => void;
  };
  // Runs again rather than returning on a flag: the window object of a popup's
  // first empty document outlives it, and its listeners do not.
  w.__rastroCleanup?.();

  const report = (event: CapturedEvent): void => w.__rastroGesture?.(JSON.stringify(event));

  // A frame the page itself can read is as good as the page. Any other one is
  // somebody else's: said to exist, never recorded.
  let foreign = false;
  try {
    for (let win: Window = window; win !== win.top; win = win.parent) if (!win.frameElement) foreign = true;
  } catch {
    foreign = true;
  }
  if (foreign) {
    const onForeign = (e: Event): void => {
      if (e.isTrusted) report({ kind: 'missed', what: `a frame of ${location.host || 'another site'}`, ts: Date.now() });
    };
    window.addEventListener('click', onForeign, true);
    window.addEventListener('change', onForeign, true);
    w.__rastroCleanup = () => {
      window.removeEventListener('click', onForeign, true);
      window.removeEventListener('change', onForeign, true);
    };
    return;
  }

  const attr = (el: Element, name: string): string | undefined => el.getAttribute(name) ?? undefined;
  const inputType = (el: Element): string => (el.tagName === 'INPUT' ? (attr(el, 'type') ?? 'text').toLowerCase() : '');
  const isTextField = (el: Element): boolean =>
    el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(?:submit|button|reset|image|checkbox|radio|file|hidden)$/.test(inputType(el)));
  const isEditor = (el: Element): boolean => (el as HTMLElement).isContentEditable;
  /** The element that holds the whole editor, from any paragraph inside it. */
  const editorOf = (el: Element): Element => {
    let host = el;
    while (host.parentElement && (host.parentElement as HTMLElement).isContentEditable) host = host.parentElement;
    return host;
  };
  /** The real target, also inside an open shadow root. */
  const targetOf = (e: Event): Element | null => {
    const node = e.composedPath()[0];
    return node instanceof Element ? node : null;
  };

  function role(el: Element): string | undefined {
    const explicit = attr(el, 'role');
    if (explicit) return explicit.trim().split(/\s+/)[0];
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'summary') return tag === 'button' ? 'button' : undefined;
    if (tag === 'a') return attr(el, 'href') !== undefined ? 'link' : undefined;
    if (tag === 'select') return (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'option') return 'option';
    if (tag === 'input') {
      const type = inputType(el);
      if (/^(?:submit|button|reset|image)$/.test(type)) return 'button';
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'number') return 'spinbutton';
      if (type === 'range') return 'slider';
      if (type === 'file') return undefined;
      if (attr(el, 'list') !== undefined) return 'combobox';
      return type === 'search' ? 'searchbox' : 'textbox';
    }
    return isEditor(el) ? 'textbox' : undefined;
  }

  function accessibleName(el: Element, d: DescribedElement): string | undefined {
    const button = /^(?:submit|button|reset)$/.test(inputType(el)) ? (el as HTMLInputElement).value : undefined;
    const alt = attr(el, 'alt') ?? el.querySelector('img[alt]')?.getAttribute('alt') ?? el.querySelector('svg title')?.textContent ?? undefined;
    const found = [attr(el, 'aria-label'), d.label, button, d.text, alt, attr(el, 'title'), d.placeholder].find((t) => t !== undefined && t.trim() !== '');
    return found?.replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function bundle(el: Element): LocatorBundle {
    const out: LocatorBundle = describe(el);
    const r = role(el);
    const name = accessibleName(el, out as DescribedElement);
    if (r !== undefined) out.role = r;
    if (name !== undefined) out.name = name;
    if (window !== window.top) out.frame = /^https?:$/.test(location.protocol) ? location.origin + location.pathname : location.href;
    return out;
  }

  // --- credentials ----------------------------------------------------------

  // "Show password" turns the field into a plain one, or swaps it for another:
  // what was a password once stays one, by element and by name.
  const wasPassword = new WeakSet<Element>();
  const passwordNames = new Set<string>();
  const nameOf = (el: Element): string => (el as HTMLInputElement).name || el.id;
  const notePassword = (el: Element): void => {
    wasPassword.add(el);
    if (nameOf(el) !== '') passwordNames.add(nameOf(el));
  };
  const scanPasswords = (): void => document.querySelectorAll('input[type=password]').forEach(notePassword);
  const observer = new MutationObserver((records) => {
    for (const r of records) if (r.oldValue?.toLowerCase() === 'password') notePassword(r.target as Element);
  });
  observer.observe(document, { subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
  const isSecret = (el: Element): boolean => {
    if (el.tagName !== 'INPUT') return false;
    if (inputType(el) === 'password') notePassword(el);
    return wasPassword.has(el) || passwordNames.has(nameOf(el)) || /\b(?:current-password|new-password|one-time-code|cc-csc|cc-number)\b/.test(attr(el, 'autocomplete') ?? '');
  };

  // --- reporting ------------------------------------------------------------

  function send(kind: GestureKind, el: Element, extra: { value?: string; secret?: boolean; detail?: number } = {}): void {
    report({ kind, bundle: bundle(el), secret: false, ...extra, ts: Date.now(), url: (window.top ?? window).location.href });
  }
  const missed = (what: string): void => report({ kind: 'missed', what, ts: Date.now() });

  // Text is known only when the field is left (`change`), but whatever it is
  // for comes before that: every other gesture first sends the text pending.
  const dirty = new Set<Element>();
  const textOf = (el: Element): string => (isEditor(el) ? (el as HTMLElement).innerText.replace(/\n$/, '') : (el as HTMLInputElement).value);
  const flushField = (el: Element): void => {
    if (!dirty.delete(el) || !el.isConnected) return;
    const secret = isSecret(el);
    send('fill', el, { value: secret ? '•••' : textOf(el), secret });
  };
  const flush = (): void => [...dirty].forEach(flushField);

  const onInput = (e: Event): void => {
    const el = targetOf(e);
    if (!e.isTrusted || !el) return;
    scanPasswords();
    if (isEditor(el)) dirty.add(editorOf(el));
    else if (isTextField(el)) dirty.add(el);
  };
  const onFocusOut = (e: Event): void => {
    const el = targetOf(e);
    if (e.isTrusted && el && isEditor(el)) flushField(editorOf(el));
  };

  // Enter in a field submits its form through a click the browser makes up
  // (`detail` 0). One gesture, so one step.
  let lastEnter: { form: Element | null; ts: number } | undefined;
  const formOf = (el: Element): Element | null => (el as HTMLInputElement).form ?? el.closest('form');

  const CONTROL =
    'button, a[href], summary, input, select, textarea, option, [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=tab], [role=option], [role=checkbox], [role=radio], [role=switch], [role=treeitem]';

  /** The icon inside a button stands for the button; on a page that uses none, whatever looks pressable. */
  function pressedElement(inner: Element): Element {
    const control = inner.closest(CONTROL);
    if (control) return control;
    let el = inner;
    const pointer = (n: Element): boolean => getComputedStyle(n).cursor === 'pointer';
    if (pointer(el)) while (el.parentElement && el.parentElement !== document.body && pointer(el.parentElement)) el = el.parentElement;
    while (!(el instanceof HTMLElement) && el.parentElement) el = el.parentElement;
    return el;
  }

  const onClick = (e: Event): void => {
    const inner = targetOf(e);
    if (!e.isTrusted || !inner) return;
    const click = e as MouseEvent;
    const target = pressedElement(inner);
    if (click.detail === 0 && lastEnter && lastEnter.form !== null && formOf(target) === lastEnter.form && Date.now() - lastEnter.ts < 1000) return;
    if (target === document.documentElement || target === document.body) return;
    // These say what they did with a `change` of their own.
    if (/^(?:SELECT|OPTION|TEXTAREA)$/.test(target.tagName) || (target.tagName === 'INPUT' && !/^(?:submit|button|reset|image)$/.test(inputType(target)))) return;
    const label = inner.closest('label');
    if (label?.control && !label.contains(inner.closest(CONTROL))) return;
    if (isEditor(target)) return;
    flush();
    if (target.tagName === 'CANVAS') missed('a click on a canvas (where on it is not kept)');
    send('click', target, { detail: click.detail });
  };

  const onDblClick = (e: Event): void => {
    const inner = targetOf(e);
    if (!e.isTrusted || !inner || isEditor(inner) || isTextField(inner)) return;
    send('dblclick', pressedElement(inner));
  };

  const onChange = (e: Event): void => {
    const el = targetOf(e);
    if (!e.isTrusted || !el) return;
    if (el.tagName === 'SELECT') {
      const select = el as HTMLSelectElement;
      const option = select.options[select.selectedIndex];
      flush();
      if (select.selectedOptions.length > 1) missed('a second option in a multiple choice list');
      send('select', el, { value: option ? option.text : select.value });
      return;
    }
    const type = inputType(el);
    if (type === 'checkbox' || type === 'radio') {
      flush();
      send((el as HTMLInputElement).checked ? 'check' : 'uncheck', el);
      return;
    }
    if (type === 'file') {
      // A page never learns where a chosen file came from: `input.value` is
      // `C:\\fakepath\\<name>` everywhere, on purpose. Send the name so the
      // saved flow can say what was attached, and let the caller supply the
      // real path as a parameter at run time.
      const files = Array.from((el as HTMLInputElement).files ?? []);
      flush();
      if (files.length > 1) missed('all but the first of several files');
      if (files.length > 0) send('upload', el, { value: files[0]!.name });
      return;
    }
    // The browser's own autofill changes a field nobody typed in.
    if (isTextField(el) && el.matches(':autofill')) dirty.add(el);
    flushField(el);
  };

  const onKeydown = (e: KeyboardEvent): void => {
    const inner = targetOf(e);
    if (!e.isTrusted || e.isComposing || !inner) return;
    const target = isEditor(inner) ? editorOf(inner) : inner;
    const ctrl = e.ctrlKey || e.metaKey;
    const mod = `${e.ctrlKey ? 'Control+' : ''}${e.metaKey ? 'Meta+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}`;
    const multiline = target.tagName === 'TEXTAREA' || isEditor(target);

    if (e.key === 'Enter') {
      if (multiline && e.shiftKey && !ctrl) return; // a line break, part of the text
      // The browser turns it into a click, which is reported as one.
      if (!ctrl && !isTextField(target) && target.closest('button, a[href], summary, select')) return;
      if (/^(?:submit|button|reset|image)$/.test(inputType(target))) return;
      flush();
      if (!multiline) lastEnter = { form: formOf(target), ts: Date.now() };
    } else if (e.key === 'Escape') {
      flush();
    } else if (/^Arrow(?:Up|Down)$/.test(e.key)) {
      // Moves through suggestions and menus; elsewhere it moves the caret or the page.
      const widget = target.matches('[role=combobox], [role=listbox], [role=menu], [role=menuitem], [role=option], [aria-autocomplete], [aria-haspopup], [aria-expanded], [aria-activedescendant]');
      if (!widget || multiline) return;
      flush();
    } else if (ctrl && e.key.length === 1 && !e.getModifierState('AltGraph') && !/^[acvxzyr]$/i.test(e.key)) {
      flush();
    } else {
      return;
    }
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (target === document.body || target === document.documentElement) {
      report({ kind: 'press', bundle: {}, value: mod + key, secret: false, ts: Date.now(), url: (window.top ?? window).location.href });
    } else {
      send('press', target, { value: mod + key });
    }
  };

  const onContextMenu = (e: Event): void => {
    if (e.isTrusted) missed('a right click');
  };
  const onDrop = (e: Event): void => {
    if (e.isTrusted) missed('a drag and drop');
  };

  // On the window and while capturing, so a page that stops an event on its way still has it recorded.
  const listeners: [string, (e: never) => void][] = [
    ['pointerdown', scanPasswords],
    ['focusin', scanPasswords],
    ['input', onInput],
    ['focusout', onFocusOut],
    ['click', onClick],
    ['dblclick', onDblClick],
    ['change', onChange],
    ['keydown', onKeydown],
    ['contextmenu', onContextMenu],
    ['drop', onDrop],
  ];
  for (const [type, fn] of listeners) window.addEventListener(type, fn as EventListener, true);

  w.__rastroFlush = flush;
  w.__rastroCleanup = () => {
    observer.disconnect();
    for (const [type, fn] of listeners) window.removeEventListener(type, fn as EventListener, true);
  };
}
