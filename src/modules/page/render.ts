import { parseTranslationMarkup, validateTranslationMarkup, type MarkupNode } from '../../shared/contracts/markup';
import type { Result } from '../../shared/contracts/result';
import type { DomBlock, DomSnapshot } from './contracts';

export interface AppliedBlock {
  block: DomBlock;
  rendered: DomSnapshot;
}

function matchesNodes(parent: Element, nodes: ChildNode[], entireParent = false): boolean {
  if (nodes.length === 0) return entireParent && parent.childNodes.length === 0;
  let cursor: ChildNode | null = nodes[0]!;
  if (cursor.parentNode !== parent || (entireParent && cursor !== parent.firstChild)) return false;

  for (const node of nodes) {
    if (cursor !== node) return false;
    cursor = node.nextSibling;
  }
  return !entireParent || cursor === null;
}

export function matchesSnapshot(block: DomBlock, snapshot: DomSnapshot): boolean {
  return block.container.isConnected
    && matchesNodes(block.container, snapshot.nodes)
    && [...snapshot.children].every(([parent, nodes]) => matchesNodes(parent, nodes, true))
    && [...snapshot.text].every(([node, text]) => node.data === text);
}

/** Update a contiguous sibling run, preserving the identity of mapped elements. */
function replaceRun(parent: Element, current: ChildNode[], desired: ChildNode[]) {
  const end = current.at(-1)?.nextSibling ?? null;
  const retained = new Set(desired);
  // Remove superseded text first so an inline element already in the right order need not be moved.
  for (const node of current) {
    if (!retained.has(node)) node.remove();
  }
  let cursor = current.find((node) => retained.has(node)) ?? end;

  for (const node of desired) {
    if (node === cursor) cursor = node.nextSibling;
    else parent.insertBefore(node, cursor);
  }
}

export function applyTranslation(block: DomBlock, translation: string): Result<AppliedBlock | null> {
  const source = block.block.text;
  const text = translation.trim();
  const markup = parseTranslationMarkup(text);
  if (!text || !markup || !validateTranslationMarkup(source, text)) {
    return { ok: false, error: { code: 'INVALID_TRANSLATION', message: '译文的内联标记无效。' } };
  }
  if (!matchesSnapshot(block, block.original)) {
    return { ok: false, error: { code: 'INVALID_TRANSLATION', message: '页面内容已发生变化。' } };
  }
  if (source === text) return { ok: true, data: null };

  const document = block.container.ownerDocument;
  const rendered: DomSnapshot = { nodes: [], children: new Map(), text: new Map() };

  function textNode(value: string): Text {
    const node = document.createTextNode(value);
    rendered.text.set(node, value);
    return node;
  }

  function render(nodes: MarkupNode[]): ChildNode[] {
    return nodes.map((node) => {
      if (node.type === 'text') return textNode(node.text);
      const marker = block.markers.get(node.id)!;
      if (node.type === 'element') {
        const children = render(node.children);
        rendered.children.set(marker as Element, children);
      }
      return marker;
    });
  }

  rendered.nodes = render(markup);
  if (block.leadingWhitespace) rendered.nodes.unshift(textNode(block.leadingWhitespace));
  if (block.trailingWhitespace) rendered.nodes.push(textNode(block.trailingWhitespace));

  // Apply innermost children first. Marker validation guarantees every reused node stays in its original parent.
  for (const [parent, nodes] of rendered.children) {
    replaceRun(parent, block.original.children.get(parent)!, nodes);
  }
  replaceRun(block.container, block.original.nodes, rendered.nodes);

  return { ok: true, data: { block, rendered } };
}

/** An external DOM change invalidates the snapshot, so restoration never overwrites the host's newer content. */
export function restoreBlock({ block, rendered }: AppliedBlock): boolean {
  if (!matchesSnapshot(block, rendered)
    || [...block.original.text].some(([node, text]) => node.parentNode !== null || node.data !== text)) return false;

  for (const [parent, nodes] of block.original.children) {
    replaceRun(parent, rendered.children.get(parent)!, nodes);
  }
  replaceRun(block.container, rendered.nodes, block.original.nodes);
  return true;
}
