import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const chrome = process.env.TRANSLATE_CHROME_PATH ?? (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : '/usr/bin/google-chrome');
assert.ok(existsSync(chrome), 'Set TRANSLATE_CHROME_PATH to a Chrome executable.');
const temporary = mkdtempSync(join(tmpdir(), 'translate-chrome-smoke-'));
const extensionDir = join(temporary, 'extension');
const profileDir = join(temporary, 'profile');
cpSync(join(workspace, '.output/chrome-mv3'), extensionDir, { recursive: true });
const manifestPath = join(extensionDir, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
// This permission is confined to the disposable test copy and local mock server.
manifest.host_permissions = ['http://127.0.0.1/*'];
writeFileSync(manifestPath, JSON.stringify(manifest));

const requests = [];
let pageCalls = 0;
const longOriginal = 'Long sentence. '.repeat(900).trimEnd();
const longTranslated = longOriginal.replaceAll('Long sentence.', '长句。');
const pageHtml = '<!doctype html><html lang="en"><head><title>Translation smoke</title></head><body><p id="article">To manage state, use <a href="#hooks"><strong>React Hooks</strong></a> in your application.</p><script>window.originalAnchor=document.querySelector("a");window.originalStrong=document.querySelector("strong");window.originalText=document.querySelector("p").firstChild;window.originalHtml=document.querySelector("p").innerHTML;window.clickCount=0;window.originalAnchor.onclick=(event)=>{event.preventDefault();window.clickCount++}</script></body></html>';
const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.url.startsWith('/docs/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><body><nav>Common menu</nav><article></article>
      <script>
        function render(rebuild) {
          if (rebuild) document.querySelector('nav').outerHTML = '<nav>Common menu</nav>';
          document.title = 'Chapter ' + location.pathname.at(-1).toUpperCase();
          document.querySelector('article').textContent = document.title;
        }
        function go(name, rebuild) { history.pushState({}, '', '/docs/' + name); render(rebuild); }
        window.onpopstate = () => render(true);
        render();
      </script></body></html>`);
    return;
  }
  if (req.url === '/page') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(pageHtml); return; }
  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    console.log('Mock model request:', body.model, 'tools:', body.tools?.length ?? 0);
    const user = body.messages.findLast((message) => message.role === 'user');
    const input = JSON.parse(user.content.slice(user.content.indexOf('{')));
    requests.push({ model: body.model, apiKey: req.headers.authorization, input });
    const isPage = input.page.title !== 'Connection test';
    if (isPage) pageCalls++;
    const blocks = input.blocks.map((block) => {
      let text;
      if (!isPage) text = '你好';
      else if (block.text.includes('To manage state')) {
        text = pageCalls === 1 ? '<m1><m2></m2></m1>' : '在应用程序中，使用 <m1><m2>React Hooks</m2></m1> 管理状态。';
      } else if (block.text === 'New paragraph.') text = '新增段落。';
      else if (block.text.includes('Long sentence.')) text = block.text.replaceAll('Long sentence.', '长句。');
      else if (block.text === 'Common menu' || block.text.startsWith('Chapter ')) text = '译：' + block.text;
      else throw new Error('Unexpected block in smoke test');
      return { blockId: block.blockId, text };
    });
    const toolName = body.tools?.[0]?.function?.name;
    const message = toolName
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_translation', type: 'function', function: { name: toolName, arguments: JSON.stringify({ blocks }) } }] }
      : { role: 'assistant', content: JSON.stringify({ blocks }) };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-smoke', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message, finish_reason: toolName ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  } catch (error) {
    console.error('Mock server error:', error.message);
    res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Invalid mock request' } }));
  }
});

const browser = spawn(chrome, [
  '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--user-data-dir=' + profileDir, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
let stderr = '';
browser.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
let nextId = 0;
let buffer = '';
const pending = new Map();
browser.stdio[4].on('data', (chunk) => {
  buffer += chunk.toString();
  for (;;) {
    const end = buffer.indexOf('\0');
    if (end < 0) break;
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === 'Runtime.exceptionThrown') console.log('Runtime exception:', message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    if (message.method === 'Target.attachedToTarget' && message.params.targetInfo.type === 'service_worker') {
      void cdp('Runtime.enable', {}, message.params.sessionId).catch(() => {});
    }
    const entry = pending.get(message.id);
    if (!entry) continue;
    pending.delete(message.id);
    clearTimeout(entry.timeout);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }
});
function cdp(method, params = {}, sessionId) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('Timed out: ' + method)); }, method === 'Runtime.evaluate' ? 65000 : method === 'Browser.close' ? 1500 : 20000);
    pending.set(id, { resolve, reject, timeout });
    browser.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function evaluate(sessionId, expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
async function waitFor(callback, label) {
  let last;
  for (let n = 0; n < 80; n++) {
    try { const result = await callback(); if (result) return result; } catch (error) { last = error; }
    await sleep(150);
  }
  throw new Error('Timed out waiting for ' + label + (last ? ': ' + last.message : ''));
}
async function tab(url) {
  const { targetId } = await cdp('Target.createTarget', { url });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await waitFor(() => evaluate(sessionId, 'location.href === ' + JSON.stringify(url) + ' && document.readyState === "complete"'), url);
  return sessionId;
}
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const version = await cdp('Browser.getVersion');
  console.log('Browser:', version.product);
  await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'service_worker', exclude: false }] });
  const loaded = await cdp('Extensions.loadUnpacked', { path: extensionDir });
  assert.ok(loaded.id, 'Extension load returned no ID');
  console.log('Loaded isolated extension.');
  const pageUrl = baseUrl + '/page';
  const page = await tab(pageUrl);
  console.log('Page loaded.');
  const options = await tab('chrome-extension://' + loaded.id + '/options.html');
  console.log('Options page loaded.');
  await cdp('Runtime.enable', {}, options);
  const send = (message) => evaluate(options, 'chrome.runtime.sendMessage(' + JSON.stringify(message) + ')');
  const model = { provider: 'openai-compatible', model: 'smoke-model', baseUrl: baseUrl + '/v1' };
  const settings = { model, translation: { targetLanguage: 'zh-CN', style: 'natural', displayMode: 'replace', preserveProperNouns: true, terminology: [] }, maxConcurrency: 2 };
  console.log('Saving model settings…');
  const saved = await send({ type: 'settings.save', settings, apiKey: 'test-key' });
  assert.equal(saved?.ok, true, JSON.stringify(saved));
  assert.equal(saved.data.hasApiKey, true);
  await evaluate(options, 'chrome.storage.session.clear()');
  assert.equal((await send({ type: 'settings.get' })).data.hasApiKey, true);
  const tabId = await evaluate(options, '(async () => (await chrome.tabs.query({})).find(t => t.url === ' + JSON.stringify(pageUrl) + ').id)()');
  const contentStorageAccess = await evaluate(options, `(async () => {
    const [injected] = await chrome.scripting.executeScript({
      target: {tabId: ${tabId}},
      func: async () => {
        try {
          await chrome.storage.local.get(null);
          return true;
        } catch {
          return false;
        }
      }
    });
    return injected.result;
  })()`);
  assert.equal(contentStorageAccess, false, 'Content scripts must not have access to saved API keys');
  console.log('Settings saved; testing model…');
  const connected = await send({ type: 'model.test', model });
  assert.equal(connected?.ok, true, JSON.stringify(connected));
  console.log('Model connection via real DeepAgent succeeded.');
  console.log('Starting page translation, tab:', tabId);
  const start = await send({ type: 'translation.start', tabId });
  assert.equal(start?.ok, true, JSON.stringify(start));
  const status = await waitFor(async () => {
    const result = await send({ type: 'translation.status', tabId });
    if (!result?.ok) throw new Error(JSON.stringify(result));
    if (result.data.state === 'failed') throw new Error(JSON.stringify(result.data));
    return result.data.state === 'translated' && result.data;
  }, 'translated status');
  assert.equal(status.progress.translated, 1);
  assert.equal(status.progress.failed, 0);
  assert.equal(pageCalls, 2, 'Invalid markup was not retried exactly once');
  assert.ok(requests.every((request) => request.model === 'smoke-model' && request.apiKey === 'Bearer test-key'));
  const translated = await evaluate(page, '({text:document.querySelector("p").textContent,anchor:document.querySelector("a")===window.originalAnchor,strong:document.querySelector("strong")===window.originalStrong})');
  assert.deepEqual(translated, { text: '在应用程序中，使用 React Hooks 管理状态。', anchor: true, strong: true });
  assert.equal(await evaluate(page, 'window.originalAnchor.click(); window.clickCount'), 1);

  await evaluate(page, `(() => {
    const added = document.createElement('p');
    added.id = 'new-paragraph';
    added.textContent = 'New paragraph.';
    const longBlock = document.createElement('p');
    longBlock.id = 'long-paragraph';
    const strong = document.createElement('strong');
    strong.textContent = ${JSON.stringify(longOriginal)};
    window.dynamicStrong = strong;
    longBlock.append(strong);
    document.body.append(added, longBlock);
  })()`);
  await waitFor(() => evaluate(page, `document.querySelector('#new-paragraph').textContent === '新增段落。' && document.querySelector('#long-paragraph').textContent === ${JSON.stringify(longTranslated)}`), 'incremental long-text translation');
  assert.equal(await evaluate(page, 'document.querySelector("#long-paragraph strong") === window.dynamicStrong'), true);
  await waitFor(async () => {
    const result = await send({ type: 'translation.status', tabId });
    return result?.ok && result.data.state === 'translated' && result.data.progress.translated >= 3;
  }, 'incremental translation status');
  const translatedBlocks = requests.flatMap((request) => request.input.blocks);
  assert.equal(translatedBlocks.filter((block) => block.text.includes('To manage state')).length, 2);
  assert.equal(translatedBlocks.filter((block) => block.text === 'New paragraph.').length, 1);
  assert.ok(translatedBlocks.filter((block) => block.text.includes('Long sentence.')).length > 1);
  for (const request of requests) {
    assert.ok(request.input.blocks.reduce((size, block) => size + block.text.length, 0) <= 6000);
  }
  assert.equal((await send({ type: 'translation.cancel', tabId })).ok, true);
  await evaluate(page, 'const stopped = document.createElement("p"); stopped.id="stopped-paragraph"; stopped.textContent="Leave this alone."; document.body.append(stopped);');
  const callsAtStop = pageCalls;
  await sleep(300);
  assert.equal(pageCalls, callsAtStop);
  assert.equal(await evaluate(page, 'document.querySelector("#stopped-paragraph").textContent'), 'Leave this alone.');

  const restored = await send({ type: 'translation.restore', tabId });
  assert.equal(restored?.ok, true, JSON.stringify(restored));
  assert.equal(await evaluate(page, 'document.querySelector("p").innerHTML===window.originalHtml && document.querySelector("p").firstChild===window.originalText && document.querySelector("a")===window.originalAnchor'), true);
  assert.equal(await evaluate(page, `document.querySelector('#new-paragraph').textContent === 'New paragraph.' && document.querySelector('#long-paragraph').textContent === ${JSON.stringify(longOriginal)} && document.querySelector('#long-paragraph strong') === window.dynamicStrong`), true);
  assert.equal(saved.data.settings.autoTranslate, false);
  const optedIn = await send({ type: 'settings.save', settings: { ...settings, autoTranslate: true } });
  assert.equal(optedIn.data.settings.autoTranslate, true);
  await cdp('Page.reload', {}, options);
  await waitFor(() => evaluate(options, 'document.querySelector("#auto-translate")?.checked'), 'saved auto-translate option');

  const docs = await tab(baseUrl + '/docs/a');
  const docsId = await evaluate(options, '(async () => (await chrome.tabs.query({})).find(t => t.url?.endsWith("/docs/a")).id)()');
  const control = type => send({ type: 'translation.' + type, tabId: docsId });
  const article = (name) => waitFor(() => evaluate(docs, 'document.querySelector("article")?.textContent === ' + JSON.stringify(name)), name);
  const getSession = () => evaluate(options, '(async () => (await chrome.storage.session.get("translation-session:' + docsId + '"))["translation-session:' + docsId + '"])()');
  assert.equal((await control('start')).ok, true);
  await article('译：Chapter A');
  const session = await getSession();
  assert.ok(session?.active);
  const initialCalls = pageCalls;
  const other = await tab(baseUrl + '/docs/a');
  await evaluate(docs, 'window.navText = document.querySelector("nav").firstChild; go("b")');
  await article('译：Chapter B');
  assert.equal(await evaluate(docs, 'document.querySelector("nav").firstChild === window.navText'), true);
  assert.deepEqual(requests.at(-1).input.blocks.map(b => b.text), ['Chapter B']);
  assert.equal(pageCalls, initialCalls + 1);
  assert.equal(await evaluate(other, 'document.querySelector("article").textContent'), 'Chapter A');
  await evaluate(docs, 'history.back()');
  await article('译：Chapter A');
  assert.equal(pageCalls, initialCalls + 1, 'Returning to A should not make any model calls');
  await evaluate(docs, 'go("b", true)');
  await article('译：Chapter B');
  assert.equal(await evaluate(docs, 'document.querySelector("nav").textContent'), '译：Common menu');
  assert.equal(pageCalls, initialCalls + 1, 'Rebuilt menu and article should hit cache');
  await cdp('Page.navigate', { url: baseUrl + '/docs/c' }, docs);
  await article('译：Chapter C');
  assert.deepEqual(requests.at(-1).input.blocks.map(b => b.text), ['Chapter C']);
  assert.equal((await getSession()).sessionId, session.sessionId);
  assert.equal((await control('cancel')).ok, true);
  await evaluate(docs, 'go("d")');
  await sleep(500);
  assert.equal(await evaluate(docs, 'document.querySelector("article").textContent'), 'Chapter D');
  assert.equal((await control('start')).ok, true);
  await article('译：Chapter D');
  const beforeReload = pageCalls;
  await cdp('Page.reload', {}, docs);
  await waitFor(async () => !(await getSession()), 'session removed on reload');
  await article('Chapter D');
  assert.equal(await evaluate(options, '(async () => Object.keys(await chrome.storage.session.get(null)).some(k => k.startsWith("translation-cache:' + session.sessionId + ':")))()'), false);
  assert.equal(pageCalls, beforeReload);
  assert.equal((await control('start')).ok, true);
  await article('译：Chapter D');
  assert.equal(pageCalls, beforeReload + 1);
  await cdp('Page.navigate', { url: 'about:blank' }, docs);
  await waitFor(async () => !(await getSession()), 'session removed when leaving origin');
  console.log('Chrome session tests passed: SPA, re-created navigation, zero-call back, same-origin full navigation, tab isolation, stop, refresh and origin change.');
  const cleared = await send({ type: 'settings.save', settings, apiKey: null });
  assert.equal(cleared?.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.data.hasApiKey, false);
  assert.equal((await send({ type: 'model.test', model })).error.code, 'NOT_CONFIGURED');
  console.log('Chrome end-to-end passed: persistent API key, content script storage isolation, key removal, DeepAgent, empty-translation retry, incremental long-text translation, stop and original DOM restoration.');
} catch (error) {
  console.error(error.stack);
  console.error('Requests observed:', requests.length, 'Page calls:', pageCalls);
  try { console.log('Targets:', (await cdp('Target.getTargets')).targetInfos.map(({type,url}) => ({type,url}))); } catch {}
  console.error('Chrome relevant errors:', stderr.split('\n').filter(line => /service.worker|extension|uncaught|javascript/i.test(line)).slice(-6).join('\n'));
  process.exitCode = 1;
} finally {
  try { await cdp('Browser.close'); } catch {}
  browser.kill('SIGTERM');
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await sleep(300);
  rmSync(temporary, { recursive: true, force: true });
}
