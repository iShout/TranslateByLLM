// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../shared/contracts/result';
import { DEFAULT_SETTINGS } from '../../shared/contracts/settings';
import type { TranslationBatch, TranslationBatchResult } from '../../shared/contracts/translation';
import type { PageTranslationTransport } from './contracts';
import { DocumentTranslationController } from './controller';
import { extractPage, extractPageAsync } from './extract';
import { applyTranslation, restoreBlock } from './render';
import { routeKey } from './route';

const preferences = DEFAULT_SETTINGS.translation;

beforeEach(() => {
  window.history.replaceState({}, '', '/');
  document.body.replaceChildren();
  document.documentElement.lang = 'en';
});

describe('semantic DOM extraction and rendering', () => {
  it('groups inline descendants and preserves original elements, listeners, and whitespace through reordering', () => {
    document.body.innerHTML = '<article><h2>Introduction</h2><p>  Read <a href="/docs"><strong>React Hooks</strong></a> with <code>useState()</code> &amp; friends.  </p></article>';
    const paragraph = document.querySelector('p')!;
    const anchor = paragraph.querySelector('a')!;
    const strong = paragraph.querySelector('strong')!;
    const code = paragraph.querySelector('code')!;
    const originalNodes = Array.from(paragraph.childNodes);
    const originalHtml = paragraph.innerHTML;
    const clicked = vi.fn();
    anchor.addEventListener('click', (event) => { event.preventDefault(); clicked(); });

    const page = extractPage(document, 'page1');
    expect(page.blocks.map(({ block }) => block.text)).toEqual([
      'Introduction',
      'Read <m1><m2>React Hooks</m2></m1> with <m3/> &amp; friends.',
    ]);
    const item = page.blocks[1]!;
    expect(item.block.context?.heading).toBe('Introduction');

    const result = applyTranslation(item, '使用<m3/>阅读<m1><m2>React Hooks</m2></m1> &amp; 朋友。');
    expect(result.ok && result.data).toBeTruthy();
    if (!result.ok || !result.data) throw new Error('Expected applied translation');
    expect(paragraph.textContent).toBe('  使用useState()阅读React Hooks & 朋友。  ');
    expect(paragraph.querySelector('a')).toBe(anchor);
    expect(anchor.querySelector('strong')).toBe(strong);
    expect(paragraph.querySelector('code')).toBe(code);
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicked).toHaveBeenCalledOnce();

    expect(restoreBlock(result.data)).toBe(true);
    expect(paragraph.innerHTML).toBe(originalHtml);
    expect(Array.from(paragraph.childNodes).every((node, index) => node === originalNodes[index])).toBe(true);
  });

  it('omits hidden content, code blocks and non-text form controls, and protects inline nodes', () => {
    document.body.innerHTML = '<div hidden>Hidden copy</div><script>console.log("private")</script><pre>source code</pre><p>123</p><input value="private"><p>Hello <span aria-hidden="true">Hidden icon</span><code>variable</code> world</p><button>Submit</button>';
    const snapshot = extractPage(document, 'page2');
    expect(snapshot.blocks.map(({ block }) => block.text)).toEqual([
      'Hello <m1/><m2/> world', 'Submit',
    ]);
  });

  it('rejects wrong marker ancestry and renders untrusted HTML as literal text', () => {
    document.body.innerHTML = '<p>Read <a><strong>docs</strong></a> &lt;m9&gt;.</p>';
    const paragraph = document.querySelector('p')!;
    const original = paragraph.innerHTML;
    const item = extractPage(document, 'page3').blocks[0]!;
    expect(item.block.text).toBe('Read <m1><m2>docs</m2></m1> &lt;m9&gt;.');
    expect(applyTranslation(item, '<m1>docs</m1><m2>文档</m2>').ok).toBe(false);
    expect(paragraph.innerHTML).toBe(original);
    const applied = applyTranslation(item, '<m1><m2>文档</m2></m1> <script>alert(1)</script>');
    expect(applied.ok).toBe(true);
    expect(paragraph.querySelector('script')).toBeNull();
    expect(paragraph.textContent).toContain('<script>alert(1)</script>');
  });

  it('reorders inline siblings within the same mapped parent and restores their order', () => {
    document.body.innerHTML = '<p>Choose <a><i>first</i> and <b>second</b></a>.</p>';
    const paragraph = document.querySelector('p')!;
    const anchor = paragraph.querySelector('a')!;
    const italic = anchor.querySelector('i')!;
    const bold = anchor.querySelector('b')!;
    const item = extractPage(document, 'page-nested').blocks[0]!;
    const applied = applyTranslation(item, '选择<m1><m3>第二</m3>再<m2>第一</m2></m1>。');
    if (!applied.ok || !applied.data) throw new Error('Expected applied translation');
    expect(anchor.firstChild).toBe(bold);
    expect(anchor.lastChild).toBe(italic);
    expect(restoreBlock(applied.data)).toBe(true);
    expect(anchor.firstChild).toBe(italic);
    expect(anchor.lastChild).toBe(bold);
    expect(paragraph.textContent).toBe('Choose first and second.');
  });

  it('does not overwrite DOM changed by the host before applying or restoring', () => {
    document.body.innerHTML = '<p>Original <strong>text</strong></p>';
    const paragraph = document.querySelector('p')!;
    let item = extractPage(document, 'page4').blocks[0]!;
    paragraph.firstChild!.textContent = 'Changed ';
    expect(applyTranslation(item, '译文<m1>文本</m1>').ok).toBe(false);
    expect(paragraph.textContent).toBe('Changed text');

    item = extractPage(document, 'page4').blocks[0]!;
    const applied = applyTranslation(item, '译文<m1>文本</m1>');
    if (!applied.ok || !applied.data) throw new Error('Expected applied translation');
    paragraph.firstChild!.textContent = 'Newer ';
    expect(restoreBlock(applied.data)).toBe(false);
    expect(paragraph.textContent).toBe('Newer 文本');
  });
});

function translatedBatch(batch: TranslationBatch): Result<TranslationBatchResult> {
  return {
    ok: true,
    data: {
      jobId: batch.jobId,
      pageId: batch.pageId,
      batchId: batch.batchId,
      blocks: batch.blocks.map(({ blockId, text }) => ({ blockId, status: 'translated', text: `译 ${text}` })),
    },
  };
}

function deferredTransport() {
  const pending: Array<{ batch: TranslationBatch; resolve: (result: Result<TranslationBatchResult>) => void }> = [];
  const transport: PageTranslationTransport = {
    translateBatch(batch) {
      return new Promise((resolve) => { pending.push({ batch, resolve }); });
    },
    async reportStatus() { return { ok: true, data: null }; },
  };
  return { pending, transport };
}

describe('page task lifecycle', () => {
  it('ignores ordinary anchors and distinguishes query and hash-router destinations', () => {
    expect(routeKey('/docs?q=test#intro')).toBe('/docs?q=test');
    expect(routeKey('/docs#/build#top')).toBe('/docs#/build');
    expect(routeKey('/docs#!article')).toBe('/docs#!article');
    expect(routeKey('/docs#/build')).not.toBe(routeKey('/docs#/read'));
  });

  it('keeps the original navigation nodes through SPA transitions and restores the latest article', async () => {
    document.body.innerHTML = '<nav><button>Home</button></nav><div role="navigation"><p>Docs</p></div><article>Local server</article>';
    const button = document.querySelector('button')!;
    const source = button.firstChild;
    const article = document.querySelector('article')!;
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('local', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.batch.blocks.map((block) => block.navigation)).toEqual([true, true, undefined]);
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    const translated = button.firstChild;

    window.history.pushState({}, '', '#section');
    expect(controller.getStatus().state).toBe('translated');
    window.history.pushState({}, '', '#/build');
    expect(controller.getStatus().state).toBe('cancelled');
    expect(controller.getStatus().error).toBeUndefined();
    button.classList.add('selected');
    article.textContent = 'Build a server';
    const latest = article.firstChild;
    controller.start('build', preferences, 1, true);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(button.firstChild).toBe(translated);
    expect(pending[1]!.batch.blocks.map((block) => block.text)).toEqual(['Build a server']);
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(controller.getStatus().progress).toEqual({ total: 3, translated: 3, failed: 0 });
    expect(article.textContent).toBe('译 Build a server');

    window.history.replaceState({}, '', '#!/another');
    controller.start('same-body', preferences, 1, true);
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(pending).toHaveLength(2);
    expect(button.firstChild).toBe(translated);
    expect((await controller.restoreAsync()).ok).toBe(true);
    expect(button.firstChild).toBe(source);
    expect(article.firstChild).toBe(latest);
  });

  it('restores a translated article that the router detached and later reattached', async () => {
    document.body.innerHTML = '<article>Original text</article>';
    const article = document.querySelector('article')!;
    const original = article.firstChild;
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('first', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    window.history.pushState({}, '', '/empty');
    article.remove();
    controller.start('second', preferences, 1, true);
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    window.history.pushState({}, '', '/');
    document.body.append(article);
    controller.start('return', preferences, 1, true);
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(pending).toHaveLength(1);
    expect((await controller.restoreAsync()).ok).toBe(true);
    expect(article.firstChild).toBe(original);
  });

  it('does not submit translated remnants when a route replaces only part of an inline block', async () => {
    document.body.innerHTML = '<p>Read <strong>this article</strong> first</p>';
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('first', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    window.history.pushState({}, '', '/next');
    document.querySelector('strong')!.textContent = 'next article';
    controller.start('second', preferences, 1, true);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.batch.blocks.map((block) => block.text)).toEqual(['<m1>next article</m1>']);
    controller.cancel('second');
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
  });

  it('returns immediately, limits concurrent batches, applies progressively, and ignores a cancelled response', async () => {
    document.body.innerHTML = Array.from({ length: 10 }, (_, index) => `<p>Paragraph ${index}</p>`).join('');
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    const started = controller.start('job1', preferences, 1);
    expect(started.ok && started.data.state).toBe('starting');
    expect(pending).toHaveLength(0);
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(controller.getStatus().progress).toEqual({ total: 10, translated: 8, failed: 0 });
    expect(document.querySelector('p')!.textContent).toBe('译 Paragraph 0');
    expect(document.querySelector('p:last-child')!.textContent).toBe('Paragraph 9');

    controller.cancel('job1');
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    await Promise.resolve();
    expect(controller.getStatus().state).toBe('cancelled');
    expect(document.querySelector('p:last-child')!.textContent).toBe('Paragraph 9');
    expect(controller.restore().ok).toBe(true);
    expect(document.querySelector('p')!.textContent).toBe('Paragraph 0');
  });

  it('restores original text before starting another translation', async () => {
    document.body.innerHTML = '<p>Original phrase</p>';
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('job1', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(document.querySelector('p')!.textContent).toBe('译 Original phrase');

    controller.start('job2', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(document.querySelector('p')!.textContent).toBe('Original phrase');
    expect(pending[1]!.batch.blocks[0]!.text).toBe('Original phrase');
    controller.cancel('job2');
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
  });

  it('treats a cancelled Background response as cancellation instead of a failed translation', async () => {
    document.body.innerHTML = '<p>Original phrase</p>';
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('cancel-in-background', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve({ ok: false, error: { code: 'CANCELLED', message: 'Cancelled' } });
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('cancelled'));
    expect(controller.getStatus().progress?.failed).toBe(0);
    expect(document.querySelector('p')!.textContent).toBe('Original phrase');
  });

  it('guards against obsolete results after a SPA route change', async () => {
    document.body.innerHTML = '<p>Original phrase</p>';
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('job3', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    window.history.pushState({}, '', '/new-route');
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('cancelled'));
    expect(document.querySelector('p')!.textContent).toBe('Original phrase');
  });
});

describe('incremental page translation', () => {
  it('coalesces new content without resubmitting rendered blocks, and stops observing after cancel', async () => {
    document.body.innerHTML = '<p>Original paragraph</p>';
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('incremental', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    document.body.insertAdjacentHTML('beforeend', '<article><p>Added first</p><p>Added second</p></article>');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const initial = pending[0]!.batch;
    const update = pending[1]!.batch;
    expect(update.pageId).toBe(initial.pageId);
    expect(update.batchId).not.toBe(initial.batchId);
    expect(update.blocks.map((block) => block.text)).toEqual(['Added first', 'Added second']);
    expect(update.blocks.every((block) => !initial.blocks.some((previous) => previous.blockId === block.blockId))).toBe(true);
    pending[1]!.resolve(translatedBatch(update));
    await vi.waitFor(() => expect(controller.getStatus().progress).toEqual({ total: 3, translated: 3, failed: 0 }));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pending).toHaveLength(2);

    controller.cancel('incremental');
    document.body.insertAdjacentHTML('beforeend', '<p>After cancel</p>');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pending).toHaveLength(2);
    expect(controller.getStatus().state).toBe('cancelled');
    expect((await controller.restoreAsync()).ok).toBe(true);
    expect([...document.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'Original paragraph', 'Added first', 'Added second', 'After cancel',
    ]);
  });

  it('rebuilds the complete source after adjacent inline additions and preserves the new host nodes on restore', async () => {
    document.body.innerHTML = '<p>Read <a>documentation</a></p>';
    const paragraph = document.querySelector('p')!;
    const link = paragraph.querySelector('a')!;
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('inline-update', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    const appended = document.createTextNode(' today');
    paragraph.appendChild(appended);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.batch.blocks.map((block) => block.text)).toEqual(['Read <m1>documentation</m1> today']);
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(paragraph.querySelector('a')).toBe(link);
    expect((await controller.restoreAsync()).ok).toBe(true);
    expect(paragraph.textContent).toBe('Read documentation today');
    expect(paragraph.lastChild).toBe(appended);
  });

  it('rescans a host replacement that made the first model response obsolete', async () => {
    document.body.innerHTML = '<p>Original paragraph</p>';
    const paragraph = document.querySelector('p')!;
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('stale-update', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    paragraph.textContent = 'New source';
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(paragraph.textContent).toBe('New source');
    expect(pending[1]!.batch.blocks.map((block) => block.text)).toEqual(['New source']);
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(paragraph.textContent).toBe('译 New source');
    expect(controller.getStatus().progress).toEqual({ total: 2, translated: 1, failed: 1 });
    await controller.restoreAsync();
    expect(paragraph.textContent).toBe('New source');
  });

  it('translates a host text-node replacement after the initial translation', async () => {
    document.body.innerHTML = '<p>Original paragraph</p>';
    const paragraph = document.querySelector('p')!;
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('host-update', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    const hostNode = paragraph.firstChild as Text;
    hostNode.data = 'Updated source';
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.batch.blocks.map((block) => block.text)).toEqual(['Updated source']);
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect((await controller.restoreAsync()).ok).toBe(true);
    expect(paragraph.textContent).toBe('Updated source');
    expect(paragraph.firstChild).toBe(hostNode);
  });

  it('never submits remaining translated siblings when the host replaces part of a rendered block', async () => {
    document.body.innerHTML = '<p>Original <strong>emphasis</strong> at the end.</p>';
    const paragraph = document.querySelector('p')!;
    const strong = paragraph.querySelector('strong')!;
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('mixed-update', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    strong.textContent = 'Changed content';
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.batch.blocks.map((block) => block.text)).toEqual(['<m1>Changed content</m1>']);
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));
    expect(paragraph.querySelector('strong')).toBe(strong);
    expect((await controller.restoreAsync()).ok).toBe(false);
    expect(strong.textContent).toBe('Changed content');
  });

  it('restores while an incremental request is pending without applying its late response', async () => {
    document.body.innerHTML = '<p>Original paragraph</p>';
    const { pending, transport } = deferredTransport();
    const controller = new DocumentTranslationController(document, transport);
    controller.start('restore-pending', preferences, 1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(translatedBatch(pending[0]!.batch));
    await vi.waitFor(() => expect(controller.getStatus().state).toBe('translated'));

    document.body.insertAdjacentHTML('beforeend', '<p>Added paragraph</p>');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect((await controller.restoreAsync()).ok).toBe(true);
    pending[1]!.resolve(translatedBatch(pending[1]!.batch));
    document.body.insertAdjacentHTML('beforeend', '<p>After restore</p>');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pending).toHaveLength(2);
    expect(controller.getStatus().state).toBe('idle');
    expect([...document.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'Original paragraph', 'Added paragraph', 'After restore',
    ]);
  });

  it('yields to the event loop while scanning a long page', async () => {
    document.body.innerHTML = Array.from({ length: 150 }, (_, index) => `<p>Paragraph ${index}</p>`).join('');
    let yielded = false;
    setTimeout(() => { yielded = true; }, 0);
    const snapshot = await extractPageAsync(document, 'long-page', {}, () => true);
    expect(yielded).toBe(true);
    expect(snapshot?.blocks).toHaveLength(150);
  });
});
