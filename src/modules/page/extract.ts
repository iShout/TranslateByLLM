import { escapeMarkupText } from '../../shared/contracts/markup';
import type { DomBlock, DomSnapshot, PageSnapshot } from './contracts';
import { yieldToPage } from './yield';

const blockTags = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BUTTON', 'CAPTION', 'DD', 'DETAILS',
  'DIALOG', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN',
  'MENU', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD',
  'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

const excludedTags = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
const protectedTags = new Set([
  'PRE', 'CODE', 'KBD', 'SAMP', 'VAR', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION',
  'IMG', 'PICTURE', 'BR', 'WBR', 'SVG', 'MATH', 'IFRAME', 'FRAME', 'CANVAS',
  'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'SLOT',
]);

type ElementKind = 'inline' | 'block' | 'protected' | 'skip';
type Work<T> = Generator<void, T>;

interface ExtractionOptions {
  roots?: readonly Element[];
  skipNode?: (node: Node) => boolean;
  nextBlockId?: () => string;
}

function hasLetters(text: string): boolean {
  return /\p{L}/u.test(text);
}

function styleFor(element: Element): CSSStyleDeclaration {
  return element.ownerDocument.defaultView!.getComputedStyle(element);
}

export function isBlockBoundary(element: Element, style = styleFor(element)): boolean {
  return blockTags.has(element.tagName.toUpperCase()) || element.localName.includes('-')
    || (style.display !== '' && style.display !== 'none' && style.display !== 'contents'
      && !style.display.startsWith('inline') && !style.display.startsWith('ruby'));
}

function basicKind(element: Element): ElementKind {
  const tag = element.tagName.toUpperCase();
  if (excludedTags.has(tag)) return 'skip';

  const style = styleFor(element);
  const block = isBlockBoundary(element, style);
  const protectedElement = element.namespaceURI !== 'http://www.w3.org/1999/xhtml'
    || protectedTags.has(tag) || (element as HTMLElement).isContentEditable
    || (element.hasAttribute('contenteditable') && element.getAttribute('contenteditable') !== 'false')
    || element.getAttribute('translate') === 'no' || element.classList.contains('notranslate')
    || element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true'
    || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
    || style.contentVisibility === 'hidden';
  if (protectedElement) return block ? 'skip' : 'protected';
  return block ? 'block' : 'inline';
}

export function isProtectedElement(element: Element): boolean {
  const kind = basicKind(element);
  return kind === 'protected' || kind === 'skip';
}

/** Expand a changed inline subtree to its semantic block without rescanning the document. */
export function semanticContainer(node: Node): Element | null {
  let element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  while (element && element.parentElement && element !== element.ownerDocument.body && !isBlockBoundary(element)) {
    element = element.parentElement;
  }
  return element;
}

function priorityFor(document: Document, nodes: ChildNode[]): DomBlock['block']['priority'] {
  const range = document.createRange();
  range.setStartBefore(nodes[0]!);
  range.setEndAfter(nodes.at(-1)!);
  const rect = typeof range.getBoundingClientRect === 'function'
    ? range.getBoundingClientRect()
    : nodes[0]!.parentElement!.getBoundingClientRect();
  const viewport = document.defaultView!;
  const width = viewport.innerWidth;
  const height = viewport.innerHeight;

  if (rect.bottom > 0 && rect.top < height && rect.right > 0 && rect.left < width) return 'visible';
  if (rect.bottom > -height && rect.top < height * 2 && rect.right > -width && rect.left < width * 2) return 'nearby';
  return 'offscreen';
}

/** One traversal serves the synchronous tests and the cooperative page scanner. */
function* scanPage(document: Document, pageId: string, options: ExtractionOptions): Work<PageSnapshot> {
  const blocks: DomBlock[] = [];
  const contextTexts: string[] = [];
  const kinds = new WeakMap<Element, ElementKind>();
  const letterContent = new WeakMap<Element, boolean>();
  const skipNode = options.skipNode ?? (() => false);
  let heading: string | undefined;

  function* classify(element: Element): Work<ElementKind> {
    if (skipNode(element)) return 'skip';
    const cached = kinds.get(element);
    if (cached) return cached;

    yield;
    let kind = basicKind(element);
    if (kind === 'inline') {
      for (const child of Array.from(element.childNodes)) {
        yield;
        if (skipNode(child)) {
          kind = 'block';
          break;
        }
        if (child.nodeType === Node.ELEMENT_NODE) {
          const childKind = yield* classify(child as Element);
          if (childKind === 'block' || childKind === 'skip') {
            kind = 'block';
            break;
          }
        }
      }
    }

    kinds.set(element, kind);
    return kind;
  }

  function* containsLetters(element: Element): Work<boolean> {
    const cached = letterContent.get(element);
    if (cached !== undefined) return cached;
    let result = false;
    for (const node of Array.from(element.childNodes)) {
      yield;
      if (skipNode(node)) continue;
      if (node.nodeType === Node.TEXT_NODE) result = hasLetters((node as Text).data);
      else if (node.nodeType === Node.ELEMENT_NODE && (yield* classify(node as Element)) === 'inline') {
        result = yield* containsLetters(node as Element);
      }
      if (result) break;
    }
    letterContent.set(element, result);
    return result;
  }

  function* addRun(container: Element, nodes: ChildNode[]): Work<void> {
    const markers = new Map<string, ChildNode>();
    const original: DomSnapshot = { nodes, children: new Map(), text: new Map() };
    const plainText: string[] = [];

    function* serialize(node: ChildNode): Work<string> {
      yield;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node as Text;
        original.text.set(text, text.data);
        plainText.push(text.data);
        return escapeMarkupText(text.data);
      }

      const id = `m${markers.size + 1}`;
      markers.set(id, node);
      if (node.nodeType !== Node.ELEMENT_NODE) return `<${id}/>`;

      const element = node as Element;
      if ((yield* classify(element)) !== 'inline' || !(yield* containsLetters(element))) return `<${id}/>`;
      const children = Array.from(element.childNodes);
      original.children.set(element, children);
      const pieces: string[] = [];
      for (const child of children) pieces.push(yield* serialize(child));
      return `<${id}>${pieces.join('')}</${id}>`;
    }

    const pieces: string[] = [];
    for (const node of nodes) pieces.push(yield* serialize(node));
    const serialized = pieces.join('');
    const contextText = plainText.join('').replace(/\s+/gu, ' ').trim();
    if (!hasLetters(contextText) || !container.isConnected || nodes.some((node) => node.parentNode !== container)) return;

    if (/^H[1-6]$/.test(container.tagName)) heading = contextText.slice(0, 500);
    blocks.push({
      block: {
        blockId: options.nextBlockId?.() ?? `b${blocks.length + 1}`,
        text: serialized.trim(),
        priority: priorityFor(document, nodes),
        ...(container.closest('nav, [role="navigation"]') ? { navigation: true } : {}),
        context: { heading },
      },
      container,
      markers,
      original,
      leadingWhitespace: serialized.match(/^\s+/u)?.[0] ?? '',
      trailingWhitespace: serialized.match(/\s+$/u)?.[0] ?? '',
    });
    contextTexts.push(contextText.slice(0, 500));
  }

  function* visit(container: Element): Work<void> {
    let run: ChildNode[] = [];
    function* flush(): Work<void> {
      if (run.length) yield* addRun(container, run);
      run = [];
    }

    for (const node of Array.from(container.childNodes)) {
      yield;
      if (node.parentNode !== container) continue;
      const kind = skipNode(node) ? 'skip'
        : node.nodeType === Node.ELEMENT_NODE ? yield* classify(node as Element) : 'inline';
      if (kind === 'block' || kind === 'skip') {
        yield* flush();
        if (kind === 'block') yield* visit(node as Element);
      } else {
        run.push(node);
      }
    }
    yield* flush();
  }

  const roots = options.roots ?? (document.body ? [document.body] : []);
  for (const root of roots) {
    if (!document.body?.contains(root) || skipNode(root)) continue;
    // Scoped mutation scans can begin inside a subtree whose ancestor is hidden or protected.
    let allowed = true;
    for (let ancestor: Element | null = root; ancestor; ancestor = ancestor.parentElement) {
      yield;
      const kind = basicKind(ancestor);
      if (skipNode(ancestor) || kind === 'skip' || kind === 'protected') {
        allowed = false;
        break;
      }
      if (ancestor === document.body) break;
    }
    if (allowed) yield* visit(root);
  }

  for (const [index, item] of blocks.entries()) {
    yield;
    item.block.context = {
      ...item.block.context,
      precedingText: contextTexts[index - 1],
      followingText: contextTexts[index + 1],
    };
  }

  return {
    pageId,
    page: { title: document.title, sourceLanguage: document.documentElement.lang.trim() || undefined },
    blocks,
  };
}

export function extractPage(document: Document, pageId: string): PageSnapshot {
  const scanner = scanPage(document, pageId, {});
  let step = scanner.next();
  while (!step.done) step = scanner.next();
  return step.value;
}

export async function extractPageAsync(
  document: Document,
  pageId: string,
  options: ExtractionOptions,
  isActive: () => boolean,
): Promise<PageSnapshot | null> {
  const scanner = scanPage(document, pageId, options);
  let operations = 0;
  let started = performance.now();
  for (let step = scanner.next(); ; step = scanner.next()) {
    if (!isActive()) return null;
    if (step.done) return step.value;
    if (++operations >= 100 || performance.now() - started >= 8) {
      await yieldToPage(document);
      operations = 0;
      started = performance.now();
    }
  }
}
