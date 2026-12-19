const sites = {
  gemini: 'https://gemini.google.com/app',
  muse: 'https://muse.ai/',
};
const busy = new Set();
let museTab;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;

async function tabsFor(site) {
  return chrome.tabs.query({ url: new URL(sites[site]).origin + '/*' });
}

async function targetTab(site) {
  const tabs = await tabsFor(site);
  const saved = await chrome.storage.session.get([site, 'musePath']);
  const id = saved[site];
  const path = site === 'muse' && saved.musePath;
  const url = path ? new URL(path, sites.muse).href : sites[site];
  let tab = tabs.find(t => t.id === id);
  if (site === 'gemini') {
    tab ??= tabs[0];
  } else if (!tab || (path && new URL(tab.url).pathname !== path)) {
    tab = null;
    // Never switch an unrelated chat in a tab that belongs to the user.
    for (const candidate of tabs) {
      const state = await chrome.tabs.sendMessage(candidate.id, { action: 'probe' }).catch(() => null);
      if (state?.dedicated && (!path || new URL(candidate.url).pathname === path)) {
        tab = candidate;
        break;
      }
    }
  }
  tab ??= await chrome.tabs.create({ url, active: false });
  await chrome.storage.session.set({ [site]: tab.id });
  if (tab.discarded) await chrome.tabs.reload(tab.id);
  return tab.id;
}

async function waitForPage(id, site) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(id);
    const state = await chrome.tabs.sendMessage(id, { action: 'probe' }).catch(() => null);
    if (state?.site === site && state.ready) return;
    if (state?.login || (tab.status === 'complete' && tab.url && !tab.url.startsWith(new URL(sites[site]).origin + '/'))) {
      throw new Error('Sign in to ' + site + ' in Chrome, then try again.');
    }
    await delay(400);
  }
  throw new Error(site + ' is not ready. Check login and refresh the tab after updating the extension.');
}

async function run(data, client) {
  const { site = 'gemini', kind = 'chat', prompt, requestId } = data;
  if (!Object.hasOwn(sites, site) || !['chat', 'image', 'video'].includes(kind) ||
      (site === 'gemini' && kind !== 'chat') || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Invalid bridge request');
  }
  if (busy.has(site)) throw new Error(site + ' is busy. Wait for the current request.');
  busy.add(site);
  try {
    const id = await targetTab(site);
    if (site === 'muse') museTab = id;
    await waitForPage(id, site);
    if (client.readyState !== WebSocket.OPEN) throw new Error('Bridge disconnected');
    // Retry readiness probes only. A lost reply must never cause a second generation.
    const { musePath } = await chrome.storage.session.get('musePath');
    const result = await chrome.tabs.sendMessage(id, { action: 'inject', site, kind, prompt, requestId, pinned: site === 'muse' && musePath });
    if (!result?.text) throw new Error('No result. Check the chat before retrying.');
    return result;
  } finally {
    busy.delete(site);
    if (site === 'muse') museTab = undefined;
  }
}

// A content script supplies only a temporary same-site blob and a validated format.
// The MCP caller cannot specify a download URL, filename, or destination.
async function saveMedia({ url, format }) {
  if (!url.startsWith('blob:https://muse.ai/') || !['png','jpg','webp','mp4','webm'].includes(format)) {
    throw new Error('Unsupported Muse file');
  }
  const id = await chrome.downloads.download({
    url, filename: 'Muse/muse-' + Date.now() + '.' + format, conflictAction: 'uniquify', saveAs: false,
  });
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const [item] = await chrome.downloads.search({ id });
    if (item?.state === 'complete' && item.bytesReceived > 0) return item.filename;
    if (!item || item.state === 'interrupted') throw new Error(item?.error || 'Download interrupted');
    await delay(500);
  }
  throw new Error('Download not confirmed. Check Chrome downloads.');
}

async function status() {
  const tabs = await tabsFor('gemini');
  const { gemini, muse } = await chrome.storage.session.get(['gemini', 'muse']);
  const focusedTabId = tabs.find(t => t.id === gemini)?.id ?? tabs[0]?.id;
  const mode = focusedTabId && await chrome.tabs.sendMessage(focusedTabId, { action: 'getMode' }).catch(() => null);
  const museState = muse && await chrome.tabs.sendMessage(muse, { action: 'probe' }).catch(() => null);
  return {
    connected: socket?.readyState === WebSocket.OPEN, focusedTabId, mode,
    tabs: tabs.map(t => ({ tabId: t.id, title: t.title, focused: t.id === focusedTabId })),
    museReady: !!museState?.dedicated,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const fromMuse = sender.tab?.id === museTab && sender.origin === 'https://muse.ai' && busy.has('muse');
  if (msg.action === 'bindThread' && fromMuse && /^\/thread\/[\w-]+\/?$/.test(msg.path)) {
    chrome.storage.session.get('musePath').then(async ({ musePath }) => {
      if (musePath && musePath !== msg.path) return reply(false);
      await chrome.storage.session.set({ musePath: msg.path });
      reply(true);
    });
    return true;
  }
  if (msg.action === 'saveMedia' && fromMuse) {
    saveMedia(msg).then(path => reply({ path }), e => reply({ error: e.message }));
    return true;
  }
  if (msg.action === 'getStatus') {
    connect();
    status().then(reply);
    return true;
  }
  if (msg.action === 'focusTab') {
    tabsFor('gemini').then(async tabs => {
      if (tabs.some(t => t.id === msg.tabId)) {
        await chrome.storage.session.set({ gemini: msg.tabId });
        await chrome.tabs.update(msg.tabId, { active: true });
      }
      reply({});
    });
    return true;
  }
});

const bridgeHost = '127.0.0.1:8085';
let probing = false;
let retryTimer;

async function connect() {
  if (probing || (socket && socket.readyState <= WebSocket.OPEN)) return;
  clearTimeout(retryTimer);
  // Chrome records failed WebSocket handshakes even when onerror is handled.
  // A HEAD request checks reachability only (the WS server returns HTTP 426).
  probing = true;
  try {
    await fetch('http://' + bridgeHost + '/', {
      method: 'HEAD', mode: 'no-cors', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    retryTimer = setTimeout(connect, 3000);
    return;
  } finally {
    probing = false;
  }

  const client = socket = new WebSocket('ws://' + bridgeHost);
  const send = message => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  };
  let keepalive;
  client.onopen = () => {
    send({ action: 'identify', role: 'extension', protocol: 2 });
    keepalive = setInterval(() => send({ action: 'ping' }), 15000);
  };
  client.onmessage = async event => {
    const data = JSON.parse(event.data);
    if (data.action !== 'ask') return;
    try {
      send({ ...await run(data, client), requestId: data.requestId });
    } catch (error) {
      send({ text: 'Error: ' + error.message, isError: true, requestId: data.requestId });
    }
  };
  client.onclose = () => {
    clearInterval(keepalive);
    retryTimer = setTimeout(connect, 3000);
  };
}

// Wake the MV3 worker even when no page is open and the local server started later.
chrome.alarms.onAlarm.addListener(connect);
chrome.alarms.create('bridge-reconnect', { periodInMinutes: 0.5 });
connect();
