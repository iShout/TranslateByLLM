import {
  escapeMarkupText,
  parseTranslationMarkup,
  validateTranslationMarkup,
  type MarkupNode,
} from '../../shared/contracts/markup';

const DEFAULT_MAX_LENGTH = 6000;

type JoinPart = string | { index: number; trimStart: boolean; trimEnd: boolean };

function serialize(node: MarkupNode): string {
  if (node.type === 'text') return escapeMarkupText(node.text);
  if (node.type === 'protected') return `<${node.id}/>`;
  return `<${node.id}>${node.children.map(serialize).join('')}</${node.id}>`;
}

/** Split decoded text, escaping each piece so an entity or Unicode code point stays intact. */
function splitText(text: string, maxLength: number): string[] {
  const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  const words = new Intl.Segmenter(undefined, { granularity: 'word' });
  const chunks: string[] = [];
  let pending = '';

  function flush() {
    if (pending) chunks.push(pending);
    pending = '';
  }

  function append(value: string) {
    if (value.length > maxLength) throw new Error('Translation length limit is too small for a text character or entity.');
    if (pending.length + value.length > maxLength) flush();
    pending += value;
  }

  for (const { segment: sentence } of sentences.segment(text)) {
    const encodedSentence = escapeMarkupText(sentence);
    if (encodedSentence.length <= maxLength) {
      append(encodedSentence);
      continue;
    }

    flush();
    for (const { segment: word } of words.segment(sentence)) {
      const encodedWord = escapeMarkupText(word);
      if (encodedWord.length <= maxLength) {
        append(encodedWord);
        continue;
      }

      flush();
      for (const codePoint of word) append(escapeMarkupText(codePoint));
    }
  }

  flush();
  return chunks;
}

/** Plan model-sized markup fragments and retain the source structure needed to join their translations. */
export function planMarkupTranslation(text: string, maxLength = DEFAULT_MAX_LENGTH): {
  fragments: string[];
  join(translations: readonly string[]): string;
} {
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) throw new Error('Invalid translation length limit.');
  const nodes = parseTranslationMarkup(text);
  if (!nodes) throw new Error('Invalid translation markup.');

  const fragments: string[] = [];
  const parts: JoinPart[] = [];

  function emit(value: string) {
    const trimmed = value.trim();
    if (!trimmed) {
      if (value) parts.push(value);
      return;
    }

    // Keep boundary whitespace outside the model request so trimming by the model cannot lose it.
    const prefix = value.slice(0, value.length - value.trimStart().length);
    const suffix = value.slice(value.trimEnd().length);
    if (prefix) parts.push(prefix);
    parts.push({ index: fragments.push(trimmed) - 1, trimStart: !!prefix, trimEnd: !!suffix });
    if (suffix) parts.push(suffix);
  }

  function planSiblings(siblings: MarkupNode[]) {
    let pending = '';
    function flush() {
      emit(pending);
      pending = '';
    }
    function append(value: string) {
      if (pending.length + value.length > maxLength) flush();
      pending += value;
    }

    for (const node of siblings) {
      const encoded = serialize(node);
      if (encoded.length <= maxLength) {
        append(encoded);
      } else if (node.type === 'text') {
        for (const chunk of splitText(node.text, maxLength)) append(chunk);
      } else if (node.type === 'element') {
        const opening = `<${node.id}>`;
        const closing = `</${node.id}>`;
        if (opening.length > maxLength || closing.length > maxLength) {
          throw new Error('Translation length limit is too small for an inline marker.');
        }
        flush();
        // The oversized parent remains real markup in the joined result, but its inner fragments
        // can be translated without duplicating that marker in separate model responses.
        parts.push(opening);
        planSiblings(node.children);
        parts.push(closing);
      } else {
        throw new Error('Translation length limit is too small for a protected marker.');
      }
    }
    flush();
  }

  if (text.length <= maxLength) {
    fragments.push(text);
    parts.push({ index: 0, trimStart: false, trimEnd: false });
  } else {
    planSiblings(nodes);
  }

  return {
    fragments,
    join(translations) {
      if (translations.length !== fragments.length) throw new Error('Wrong number of translation fragments.');
      const joined = parts.map((part) => {
        if (typeof part === 'string') return part;
        let translated = translations[part.index]!;
        if (part.trimStart) translated = translated.trimStart();
        if (part.trimEnd) translated = translated.trimEnd();
        return translated;
      }).join('');
      if (!validateTranslationMarkup(text, joined)) throw new Error('Joined translation has invalid markup.');
      return joined;
    },
  };
}
