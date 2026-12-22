import { describe, expect, it } from 'vitest';
import {
  escapeMarkupText,
  parseTranslationMarkup,
  validateTranslationMarkup,
} from '../../shared/contracts/markup';
import { planMarkupTranslation } from './chunking';

function checkFragments(source: string, limit: number) {
  const plan = planMarkupTranslation(source, limit);
  for (const fragment of plan.fragments) {
    expect(fragment.length).toBeLessThanOrEqual(limit);
    expect(fragment.trim()).not.toBe('');
    expect(parseTranslationMarkup(fragment)).not.toBeNull();
  }
  expect(plan.join(plan.fragments)).toBe(source);
  return plan;
}

describe('planMarkupTranslation', () => {
  it('keeps a short valid block verbatim as a single fragment', () => {
    const source = '  <m1>Hello</m1> &amp; <m2/>\n';
    const plan = planMarkupTranslation(source);
    expect(plan.fragments).toEqual([source]);
    expect(plan.join([' <m1>你好</m1> &amp; <m2/> '])).toBe(' <m1>你好</m1> &amp; <m2/> ');
    expect(planMarkupTranslation('a'.repeat(6000)).fragments).toEqual(['a'.repeat(6000)]);
  });

  it('prefers sentence boundaries and preserves source boundary whitespace', () => {
    const source = 'First sentence. Second sentence.\nThird sentence.';
    const plan = checkFragments(source, 17);
    expect(plan.fragments).toEqual(['First sentence.', 'Second sentence.', 'Third sentence.']);
    expect(plan.join(['第一句。 ', '第二句。\n', '第三句。'])).toBe('第一句。 第二句。\n第三句。');
  });

  it('prefers whole words and falls back to code points for very long words', () => {
    const plan = checkFragments('alpha beta gamma', 9);
    expect(plan.fragments).toEqual(['alpha', 'beta', 'gamma']);
    expect(plan.join(['甲', '乙', '丙'])).toBe('甲 乙 丙');

    const longWord = checkFragments('abcdefghijklmnopqrstuvwxyz', 7);
    expect(longWord.fragments).toEqual(['abcdefg', 'hijklmn', 'opqrstu', 'vwxyz']);
  });

  it('preserves escaped entities, literal markers and multi-code-unit characters', () => {
    const source = escapeMarkupText('中文句子。包含 & <> 和字面 <m1> 标记。🙂🙂🙂');
    const plan = checkFragments(source, 8);
    for (const fragment of plan.fragments) {
      expect(fragment.replace(/&(amp|lt|gt);/g, '')).not.toContain('&');
      expect(fragment).not.toContain('<m1>');
      expect([...fragment].some((character) => {
        const codePoint = character.codePointAt(0)!;
        return codePoint >= 0xd800 && codePoint <= 0xdfff;
      })).toBe(false);
    }
  });

  it('reconstructs oversized nested inline elements around independently valid fragments', () => {
    const source = `before <m1>title <m2>${'Long sentence. '.repeat(15)}<m3/> <m4>small</m4></m2> tail</m1> after <m5/>`;
    const plan = checkFragments(source, 28);
    expect(plan.fragments.length).toBeGreaterThan(3);
    expect(plan.fragments.some((fragment) => fragment.includes('<m1>') || fragment.includes('<m2>'))).toBe(false);
    expect(plan.fragments.filter((fragment) => fragment.includes('<m3/>'))).toHaveLength(1);
    expect(plan.fragments.filter((fragment) => fragment.includes('<m4>small</m4>'))).toHaveLength(1);

    const translated = plan.join(plan.fragments.map((fragment) => fragment.replaceAll('Long sentence.', '长句。')));
    expect(translated).toBe(source.replaceAll('Long sentence.', '长句。'));
    expect(validateTranslationMarkup(source, translated)).toBe(true);
  });

  it('keeps whole protected markers and preserves whitespace without empty model fragments', () => {
    const plan = checkFragments('  <m1/>. <m2/>!  ', 5);
    expect(plan.fragments).toEqual(['<m1/>', '.', '<m2/>', '!']);

    const whitespace = ' \n\t'.repeat(20);
    const whitespacePlan = planMarkupTranslation(whitespace, 6);
    expect(whitespacePlan.fragments).toEqual([]);
    expect(whitespacePlan.join([])).toBe(whitespace);
  });

  it('rejects illegal markup, impossible limits and invalid reassembly', () => {
    expect(() => planMarkupTranslation('<m1>unclosed')).toThrow('Invalid translation markup');
    expect(() => planMarkupTranslation('text', 0)).toThrow('Invalid translation length limit');
    expect(() => planMarkupTranslation('<m123456/>', 6)).toThrow('protected marker');
    expect(() => planMarkupTranslation('<m123456>x</m123456>', 6)).toThrow('inline marker');
    expect(() => planMarkupTranslation('&amp;&amp;', 4)).toThrow('text character or entity');
    expect(() => planMarkupTranslation('🙂🙂', 1)).toThrow('text character or entity');

    const plan = planMarkupTranslation('<m1>source</m1>');
    expect(() => plan.join([])).toThrow('Wrong number');
    expect(() => plan.join(['<m2>translation</m2>'])).toThrow('invalid markup');
  });
});
