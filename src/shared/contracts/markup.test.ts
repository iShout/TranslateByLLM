import { describe, expect, it } from 'vitest';
import { escapeMarkupText, hasReadableMarkupText, parseTranslationMarkup, validateTranslationMarkup } from './markup';

describe('translation markup', () => {
  it('allows sibling reordering with intact nested and protected markers', () => {
    const source = '<m1><m2>one</m2></m1> and <m3/>';
    expect(validateTranslationMarkup(source, '<m3/> 与 <m1><m2>一</m2></m1>')).toBe(true);
  });

  it('rejects missing, duplicated, mismatched and reparented markers', () => {
    const source = '<m1><m2>one</m2></m1><m3/>';
    for (const output of [
      '<m1>一</m1><m3/>',
      '<m1><m2>一</m2></m1><m3/><m3/>',
      '<m1><m2>一</m1></m2><m3/>',
      '<m1>一</m1><m2>一</m2><m3/>',
      '<m1><m2>一</m2></m1><m3></m3>',
    ]) expect(validateTranslationMarkup(source, output)).toBe(false);
  });

  it('round-trips literal tags as text and never interprets ordinary HTML', () => {
    const literal = '<m1> & <script>alert(1)</script>';
    expect(parseTranslationMarkup(escapeMarkupText(literal))).toEqual([{ type: 'text', text: literal }]);
    expect(parseTranslationMarkup('<img src=x onerror=y>')).toEqual([{ type: 'text', text: '<img src=x onerror=y>' }]);
  });

  it('rejects structurally intact translations that lose all readable text', () => {
    expect(validateTranslationMarkup('Read this.', '。')).toBe(false);
    expect(validateTranslationMarkup('Read <m1><m2/></m1>.', '<m1><m2/></m1>。')).toBe(false);
    expect(validateTranslationMarkup('<m1><m2>Words</m2></m1>', '<m1><m2>\u200b</m2></m1>')).toBe(false);
    expect(validateTranslationMarkup('Chapter 12', '١٢')).toBe(true);
  });

  it('requires readable text within every marker that originally contained text', () => {
    const source = 'Read <m1><m2>important</m2> text</m1> and <m3>reference</m3>.';
    expect(validateTranslationMarkup(source, '阅读重要内容<m1><m2>！</m2>文本</m1>与<m3>引用</m3>。')).toBe(false);
    expect(validateTranslationMarkup(source, '阅读<m1><m2>重要</m2>文本</m1>与<m3></m3>。')).toBe(false);
    expect(validateTranslationMarkup(source, '阅读<m3>引用</m3>与<m1><m2>重要</m2>文本</m1>。')).toBe(true);
  });

  it('preserves punctuation and protected-only markup without requiring readable characters', () => {
    const source = '<m1>— &amp; <m2/></m1>。';
    expect(hasReadableMarkupText(source)).toBe(false);
    expect(validateTranslationMarkup(source, source)).toBe(true);
    expect(validateTranslationMarkup(source, '<m1>— <m2/></m1>。')).toBe(false);
    expect(validateTranslationMarkup('abc <m1>...</m1>', '翻译 <m1>...</m1>')).toBe(true);
    expect(validateTranslationMarkup('abc <m1>...</m1>', '翻译 <m1></m1>')).toBe(false);
    expect(hasReadableMarkupText('<m1>汉字</m1><m2/>')).toBe(true);
  });
});
