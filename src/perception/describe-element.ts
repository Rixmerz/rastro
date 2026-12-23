// What a page element can be found by later. `describeElement` runs inside the
// page: from the engine through `locator.evaluate`, and from the recording
// script, which receives it as source text. Keep it free of references to
// anything outside its own body.

export interface DescribedElement {
  testId?: string;
  id?: string;
  label?: string;
  placeholder?: string;
  tag: string;
  inputType?: string;
  text?: string;
  /** What the list item around it says, when only that tells it from its twins. */
  row?: string;
  css: string;
}

export function describeElement(el: Element): DescribedElement {
  const attr = (node: Element, name: string): string | undefined => node.getAttribute(name) ?? undefined;
  const squash = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();
  const tag = el.tagName.toLowerCase();

  /** A label's own words: the options of a dropdown it wraps are not part of them. */
  const labelText = (label: Element): string => {
    const copy = label.cloneNode(true) as Element;
    copy.querySelectorAll('select, textarea, script, style').forEach((n) => n.remove());
    return squash(copy.textContent);
  };

  let label: string | undefined;
  const labelledby = attr(el, 'aria-labelledby');
  if (labelledby) {
    const root = el.getRootNode() as Document | ShadowRoot;
    label = labelledby.split(/\s+/).map((id) => squash(root.getElementById?.(id)?.textContent)).filter(Boolean).join(' ') || undefined;
  } else if ('labels' in el) {
    label = Array.from((el as HTMLInputElement).labels ?? []).map(labelText).filter(Boolean).join(' ') || undefined;
  }

  function cssPath(node: Element): string {
    if (node.id) return `#${CSS.escape(node.id)}`;
    for (const name of ['data-testid', 'data-test', 'data-qa']) {
      const value = attr(node, name);
      if (value) return `[${name}="${CSS.escape(value)}"]`;
    }
    const parent = node.parentElement;
    if (!parent) return node.tagName.toLowerCase();
    const siblings = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
    const nth = siblings.indexOf(node) + 1;
    const parentPath = parent === document.body ? 'body' : cssPath(parent);
    return `${parentPath} > ${node.tagName.toLowerCase()}:nth-of-type(${nth})`;
  }

  // Twenty «Delete» buttons are told apart by the line each one is on, never
  // by their position: a new row moves them all.
  const called = (node: Element): string =>
    squash(attr(node, 'aria-label') || node.textContent || (node as HTMLInputElement).value || attr(node, 'title') || attr(node, 'placeholder') || node.querySelector('img')?.alt);
  function rowText(): string | undefined {
    const mine = called(el);
    const root = el.getRootNode() as Document | ShadowRoot;
    const twins = Array.from(root.querySelectorAll(tag)).filter((o) => o !== el && called(o) === mine);
    let row: Element | null = null;
    if (twins.length > 0) {
      let top = el;
      while (top.parentElement && !twins.some((t) => top.parentElement!.contains(t))) top = top.parentElement;
      const like = Array.from(top.parentElement?.children ?? []).some((s) => s !== top && s.tagName === top.tagName && twins.some((t) => s.contains(t)));
      if (like) row = top;
    } else if (/^(?:button|a)$/.test(tag) || el.matches('[role=button], [role=link], [role=menuitem], input[type=checkbox], input[type=radio], input[type=button]')) {
      row = el.closest('tr, [role=row], li, [role=listitem]');
    }
    if (!row || row === el) return undefined;
    const text = squash((row as HTMLElement).innerText).slice(0, 120);
    return text === '' || text === mine.slice(0, 120) ? undefined : text;
  }

  const out: DescribedElement = { tag, css: cssPath(el) };
  const testId = attr(el, 'data-testid') ?? attr(el, 'data-test') ?? attr(el, 'data-qa');
  if (testId !== undefined) out.testId = testId;
  if (el.id) out.id = el.id;
  if (label !== undefined) out.label = label;
  const placeholder = attr(el, 'placeholder');
  if (placeholder !== undefined) out.placeholder = placeholder;
  if (tag === 'input') out.inputType = attr(el, 'type') ?? 'text';
  // A dropdown's text is all its options, and an editor's is what was typed.
  const text = tag === 'select' || tag === 'textarea' || (el as HTMLElement).isContentEditable ? '' : squash(el.textContent).slice(0, 80);
  if (text !== '') out.text = text;
  const row = rowText();
  if (row !== undefined) out.row = row;
  return out;
}

/** A frame's address as a recording keeps it: a query can carry a session key and changes from one visit to the next. */
export function frameAddress(url: string): string {
  if (!/^https?:/i.test(url)) return url;
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}
