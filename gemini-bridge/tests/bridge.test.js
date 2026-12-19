import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket } from 'ws';

// Simulate the web apps, but run the actual MV3 extension, downloads and MCP stdio server.
const video = await readFile(new URL('./fixture.webm', import.meta.url));
const muse = `<aside><button data-testid="hatch-thread-row" aria-current="page">Main chat</button>
<button aria-label="New side chat" onclick="document.querySelector('dialog').showModal()">+</button></aside>
<dialog role="dialog"><input><button onclick="addChat(this.previousSibling.value); this.parentElement.close()">Create</button></dialog>
<div role="log" data-initial-history-motion="complete"><div data-message-id="1" data-message-role="assistant">old secret</div></div>
<div data-hatch-composer-root><textarea placeholder="Message"></textarea><button aria-label="傳送訊息" onclick="send()">Send</button></div>
<script>
const log = document.querySelector('[role=log]');
const input = document.querySelector('textarea');
const aside = document.querySelector('aside');
let sent = [];
function addChat(title) {
  const row = document.createElement('button');
  row.dataset.testid = 'hatch-thread-row';
  row.textContent = title;
  aside.append(row);
  row.onclick = () => {
    aside.querySelector('[aria-current]')?.removeAttribute('aria-current');
    row.setAttribute('aria-current', 'page');
    history.pushState({}, '', '/thread/side-id');
  };
}
if (location.pathname === '/thread/side-id') {
  addChat('agents調用');
  aside.lastElementChild.click();
}
function message(role, text) {
  const el = document.createElement('div');
  el.dataset.messageRole = role;
  el.dataset.messageId = String(log.children.length + 1);
  el.textContent = text;
  log.append(el);
  return el;
}
function send() {
  const text = input.value;
  sent.push([location.pathname, text]);
  input.value = '';
  message('user', '你： ' + text);
  const r = message('assistant', 'Reply ' + sent.length);
  if (!text.startsWith('Generate ')) return;
  const kind = text.startsWith('Generate one image') ? 'image' : 'video';
  const card = document.createElement('div');
  card.dataset.testid = 'hatch-chat-attachment-presentation-' + kind;
  r.append(card);
  const open = document.createElement('button');
  open.textContent = 'Open generated ' + kind;
  card.append(open);
  open.onclick = () => {
    const box = document.createElement('div');
    box.dataset.hatchMediaLightbox = '';
    box.innerHTML = '<button onclick="this.parentElement.remove()">Close</button>';
    document.body.append(box);
    const m = document.createElement(kind === 'image' ? 'img' : 'video');
    box.append(m);
    if (kind === 'image') {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.toBlob(blob => m.src = URL.createObjectURL(blob));
    } else {
      m.src = URL.createObjectURL(new Blob([Uint8Array.from(atob('${video.toString('base64')}'), c => c.charCodeAt(0))], {type:'video/webm'}));
    }
  };
}
</script>`;
const gemini = `<textarea></textarea><button class="send-button" onclick="document.querySelector('textarea').value='';document.querySelector('template').after(document.querySelector('template').content.cloneNode(true))">Send</button>
<template><div class="response-container"><message-content><div class="markdown">Gemini OK</div></message-content></div></template>`;

test('browser bridge', { timeout: 155000 }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'bridge-'));

  const portProbe = createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = portProbe.address().port;
  portProbe.close();
  const ext = join(tmp, 'ext');
  await cp(new URL('../../chrome-extension', import.meta.url), ext, { recursive: true });
  const fixture = httpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.headers.host.startsWith('muse.') ? muse : gemini);
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => fixture.close());
  const bg = join(ext, 'background.js');
  const manifest = join(ext, 'manifest.json');
  const local = (source, suffix) => source.replaceAll('https://muse.ai', 'http://muse.localhost' + suffix)
    .replaceAll('https://gemini.google.com', 'http://gemini.localhost' + suffix);
  await writeFile(manifest, local(await readFile(manifest, 'utf8'), ''));
  await writeFile(bg, local(await readFile(bg, 'utf8'), ':' + fixture.address().port).replace(':8085', ':' + port));
  const profile = join(tmp, 'profile');
  await mkdir(join(profile, 'Default'), { recursive: true });
  await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: tmp }, extensions: { ui: { developer_mode: true } },
  }));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, downloadsPath: tmp,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  t.after(async () => { await ctx.close(); await rm(tmp, { recursive: true, force: true }); });
  // Restore Chrome's own naming rules (Playwright normally replaces names with UUIDs).
  const cdp = await ctx.newCDPSession(ctx.pages()[0]);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  // Start Chrome first to exercise the interval before the bridge is listening.
  const worker = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const extensions = await ctx.newPage();
  await extensions.goto('chrome://extensions/');
  const item = extensions.locator('extensions-item#' + new URL(worker.url()).hostname);
  await item.waitFor({ state: 'visible' });
  async function checkOffline() {
    // Allow the worker to make at least one automatic reconnect attempt.
    await delay(3800);
    assert.equal(await item.locator('#errors-button').isVisible(), false, 'Chrome recorded an extension error');
  }
  await t.test('no extension errors while waiting for the bridge', checkOffline);
  const client = new Client({ name: 'bridge-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['server.js'], env: { ...process.env, BRIDGE_PORT: String(port) },
  }));
  t.after(() => client.close());
  await extensions.close();
  const ask = async (name, prompt, failed = false) => {
    const res = await client.callTool({ name, arguments: { prompt } });
    const text = res.content[0].text;
    assert.equal(res.isError, failed, text);
    return text;
  };
  const original = ctx.pages()[0];
  await t.test('tool list, invalid input, reject web origins', async () => {
    assert.deepEqual((await client.listTools()).tools.map(item => item.name),
      ['ask_gemini_web','ask_muse_web','generate_muse_image','generate_muse_video']);
    await ask('ask_muse_web', '  ', true);
    const ws = new WebSocket('ws://127.0.0.1:' + port, { origin: 'https://example.org' });
    assert.match((await once(ws, 'error'))[0].message, /401/);
  });
  await t.test('creates background tab + named side chat and refuses concurrent prompts', async () => {
    const reply = ask('ask_muse_web', '第一問');
    reply.catch(() => {});
    const page = await ctx.waitForEvent('page');
    await Promise.race([page.waitForURL('**/thread/side-id'), reply]);
    assert.match(await ask('ask_muse_web', 'busy', true), /busy/);
    assert.equal(await reply, 'Reply 1');
    assert.deepEqual(await page.evaluate(() => sent), [['/thread/side-id', '第一問']]);
    assert.equal(await original.evaluate(() => document.visibilityState), 'visible');
  });
  const page = ctx.pages().find(p => p.url().startsWith('http://muse.localhost'));
  for (const [kind, suffix] of [['image','png'], ['video','webm']]) {
    await t.test('downloads ' + kind + ' from current turn', async () => {
      const reply = await ask('generate_muse_' + kind, '海');
      const filename = reply.split('已下載至 ')[1];
      assert.ok(filename?.endsWith('.' + suffix), reply);
      assert.ok(filename.startsWith(join(tmp, 'Muse', 'muse-')), filename);
      const file = await readFile(filename);
      if (kind === 'image') assert.equal(file.toString('ascii', 1, 4), 'PNG');
      else assert.deepEqual(file, video);
    });
  }
  await t.test('never send to main chat, duplicate names or drafts', async () => {
    await page.evaluate(() => input.value = 'draft');
    await ask('ask_muse_web', 'skip', true);
    assert.equal(await page.evaluate(() => input.value), 'draft');
    await page.evaluate(() => { input.value = ''; addChat('agents調用'); });
    assert.match(await ask('ask_muse_web', 'skip', true), /多個/);
    assert.equal(await page.evaluate(() => sent.length), 3);
    assert.equal(ctx.pages().length, 2);
  });
  await t.test('wrong route and mid-send chat switch never deliver a prompt', async () => {
    await page.evaluate(() => {
      aside.lastElementChild.remove();
      input.addEventListener('input', () => history.pushState({}, '', '/thread/main'), { once: true });
    });
    assert.match(await ask('ask_muse_web', 'do not submit', true), /已變更/);
    assert.equal(await page.evaluate(() => sent.length), 3);
  });
  await t.test('closed tab reopens, main chat never receives prompt', async () => {
    await page.close();
    assert.equal(await ask('ask_muse_web', 'reopen'), 'Reply 1');
    assert.equal(ctx.pages().length, 2);
    assert.match(ctx.pages()[1].url(), /thread\/side-id$/);
  });
  await t.test('draft creation sends only the title until the dedicated chat is confirmed', async () => {
    const worker = ctx.serviceWorkers()[0];
    await worker.evaluate(() => chrome.storage.session.remove('musePath'));
    const draft = ctx.pages()[1];
    await draft.goto(new URL('/', draft.url()).href);
    await draft.evaluate(() => {
      aside.querySelector('[aria-label]').setAttribute('aria-label', '新旁聊');
      aside.querySelector('[aria-label]').onclick = () => {
        history.pushState({}, '', '/thread/new');
        log.replaceChildren();
      };
      const original = window.send;
      window.send = () => {
        original();
        if (location.pathname === '/thread/new') {
          addChat('agents調用');
          aside.lastElementChild.click();
        }
      };
    });
    assert.equal(await ask('ask_muse_web', 'private prompt'), 'Reply 2');
    assert.deepEqual(await draft.evaluate(() => sent), [
      ['/thread/new', 'agents調用'], ['/thread/side-id', 'private prompt'],
    ]);
  });
  await t.test('a login screen never receives the prompt', async () => {
    const tab = ctx.pages()[1];
    await tab.evaluate(() => { document.body.innerHTML = '<button>Log in</button>'; });
    assert.match(await ask('ask_muse_web', 'do not send', true), /Sign in/);
    assert.equal(await tab.evaluate(() => sent.length), 2);
  });
  await t.test('Gemini auto-open and immediate response', async () => {
    assert.equal(await ask('ask_gemini_web', 'hello'), 'Gemini OK');
    assert.equal(ctx.pages().length, 3);
  });
  await t.test('service shutdown and restart reconnect without errors or resubmission', async () => {
    const management = await ctx.newPage();
    await management.goto('chrome://extensions/');
    const card = management.locator('extensions-item#' + new URL(worker.url()).hostname);
    await card.waitFor({ state: 'visible' });
    await client.close();
    await delay(3800);
    assert.equal(await card.locator('#errors-button').isVisible(), false);
    const restarted = new Client({ name: 'bridge-restart', version: '1' });
    try {
      await restarted.connect(new StdioClientTransport({
        command: process.execPath, args: ['server.js'], env: { ...process.env, BRIDGE_PORT: String(port) },
      }));
      const reply = await restarted.callTool({ name: 'ask_gemini_web', arguments: { prompt: 'after restart' } });
      assert.equal(reply.content[0].text, 'Gemini OK');
      assert.equal(await ctx.pages()[2].locator('.response-container').count(), 2);
      assert.equal(await card.locator('#errors-button').isVisible(), false);
    } finally {
      await restarted.close();
    }
  });
});
