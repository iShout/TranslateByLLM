export type MarkupNode =
  | { type: 'text'; text: string }
  | { type: 'element'; id: string; children: MarkupNode[] }
  | { type: 'protected'; id: string };

export function escapeMarkupText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function decodeText(text: string): string {
  const entities: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
  };
  return text.replace(/&(amp|lt|gt);/g, (entity) => entities[entity] ?? entity);
}

/** Parse the limited placeholder grammar; all other content is plain text. */
export function parseTranslationMarkup(text: string): MarkupNode[] | null {
  const nodes: MarkupNode[] = [];
  const stack: { id: string; children: MarkupNode[] }[] = [];
  const seen = new Set<string>();
  const markers = /<(\/?)(m[1-9]\d*)(\/?)>/g;
  let offset = 0;

  const children = () => stack.at(-1)?.children ?? nodes;
  const appendText = (value: string) => {
    if (value) children().push({ type: 'text', text: decodeText(value) });
  };

  for (const match of text.matchAll(markers)) {
    const marker = match[0];
    const closing = match[1];
    const id = match[2]!;
    const selfClosing = match[3];
    const index = match.index!;
    appendText(text.slice(offset, index));
    offset = index + marker.length;

    if (closing) {
      if (selfClosing || stack.at(-1)?.id !== id) return null;
      stack.pop();
      continue;
    }

    if (seen.has(id)) return null;
    seen.add(id);

    if (selfClosing) {
      children().push({ type: 'protected', id });
    } else {
      const element = { type: 'element' as const, id, children: [] as MarkupNode[] };
      children().push(element);
      stack.push(element);
    }
  }

  appendText(text.slice(offset));
  return stack.length === 0 ? nodes : null;
}

const readableCharacter = /[\p{L}\p{N}]/u;

type ContentSummary = { readable: boolean; literal: string };
type MarkerShape = { type: 'element' | 'protected'; parent: string; content: ContentSummary };

function summarizeMarkup(nodes: MarkupNode[], parent = '', markers?: Map<string, MarkerShape>): ContentSummary {
  let readable = false;
  const literals: string[] = [];

  for (const node of nodes) {
    let content: ContentSummary;
    if (node.type === 'text') {
      content = { readable: readableCharacter.test(node.text), literal: node.text };
    } else {
      content = node.type === 'element'
        ? summarizeMarkup(node.children, node.id, markers)
        : { readable: false, literal: '' };
      markers?.set(node.id, { type: node.type, parent, content });
    }

    // Once the subtree has readable text, punctuation and whitespace can move
    // naturally within it. A subtree consisting only of symbols is kept intact.
    readable ||= content.readable;
    if (!readable) literals.push(content.literal);
  }

  return { readable, literal: readable ? '' : literals.join('') };
}

export function hasReadableMarkupText(text: string): boolean {
  const nodes = parseTranslationMarkup(text);
  return nodes !== null && summarizeMarkup(nodes).readable;
}

function preservesContent(source: ContentSummary, target: ContentSummary): boolean {
  return source.readable ? target.readable : !target.readable && source.literal === target.literal;
}

/** Preserve marker identity and readable content while allowing natural sibling reordering. */
export function validateTranslationMarkup(source: string, translation: string): boolean {
  const original = parseTranslationMarkup(source);
  const translated = parseTranslationMarkup(translation);
  if (!original || !translated) return false;

  const expected = new Map<string, MarkerShape>();
  const actual = new Map<string, MarkerShape>();
  const originalContent = summarizeMarkup(original, '', expected);
  const translatedContent = summarizeMarkup(translated, '', actual);

  return preservesContent(originalContent, translatedContent) &&
    expected.size === actual.size &&
    [...expected].every(([id, shape]) => {
      const target = actual.get(id);
      return target?.type === shape.type && target.parent === shape.parent &&
        preservesContent(shape.content, target.content);
    });
}
