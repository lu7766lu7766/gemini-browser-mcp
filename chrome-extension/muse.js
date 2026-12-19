// Muse uses a persistent main chat. Never use it as a fallback.
const NAME = 'agents調用';
const ROW = '[data-testid="hatch-thread-row"]';
const ACTIVE = '[aria-current="page"], [aria-selected="true"]';
const MESSAGE = '[data-message-id][data-message-role], [data-message-item][data-message-role]';
const SETUP = '請在 Muse 建立或確認唯一的子對話「' + NAME + '」，展開側欄並選取它，再重試。';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const all = (selector, root = document) => [...root.querySelectorAll(selector)];
const visible = el => el.checkVisibility() && el.getClientRects().length > 0;
const label = el => (el.getAttribute('aria-label') || el.title || el.innerText || '').trim();

async function waitFor(read, ms, error) {
  const deadline = Date.now() + ms;
  do {
    const value = read();
    if (value) return value;
    await sleep(400);
  } while (Date.now() < deadline);
  throw new Error(error);
}

function control(pattern, root = document) {
  return all('button, [role=button], [role=menuitem], a', root).find(el =>
    visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && pattern.test(label(el)));
}

function editor() {
  return all('[data-hatch-composer-root] textarea, [data-hatch-composer-root] [contenteditable=true], textarea[placeholder="Message"], [data-lexical-editor=true]')
    .find(el => visible(el) && !el.disabled && !el.readOnly);
}

function ready() {
  const history = document.querySelector('[role=log][data-initial-history-motion]');
  return editor() && (!history || history.dataset.initialHistoryMotion === 'complete');
}

function working() {
  return all('[data-testid=hatch-composer-stop-button], [data-hatch-composer-approval-stack]:not(:empty)').some(visible) ||
    !!control(/^(stop( task| generating)?|停止(任務|生成)?)$/i);
}

function rows() {
  return all(ROW).filter(el => !el.closest(MESSAGE));
}

function namedRows() {
  return rows().filter(row => {
    const title = row.innerText.replace(/\s*(More thread actions|更多對話動作|更多操作|更多选项|更多对话操作|未读更新|未讀更新)\s*$/i, '').trim();
    return title === NAME || row.getAttribute('title') === NAME || row.getAttribute('aria-label') === NAME;
  });
}

function threadPath() {
  return /^\/thread\/(?!new\/?$|main\/?$)[\w-]+\/?$/.test(location.pathname) ? location.pathname : null;
}

function dedicated() {
  const matches = namedRows();
  const path = threadPath();
  if (!path || matches.length !== 1 || !matches[0].matches(ACTIVE)) return null;
  const link = matches[0].closest('a[href]') || matches[0].querySelector('a[href^="/thread/"]');
  return !link || link.pathname === path ? path : null;
}

function setInput(el, value) {
  el.focus();
  if (el.isContentEditable) {
    document.execCommand('insertText', false, value);
  } else {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function guard(path) {
  if (!path || dedicated() !== path) throw new Error('Muse 子對話已變更。請先檢查「' + NAME + '」，避免重複送出。');
}

async function submit(text, checkTarget) {
  const input = editor();
  const value = () => (input.value ?? input.innerText).trim();
  if (!input || value() || working() || document.querySelector('[data-hatch-composer-root] input[type=file]')?.files.length) {
    throw new Error('Muse 正忙碌或有未送出的草稿，請先檢查子對話。');
  }
  checkTarget();
  setInput(input, text);
  const send = await waitFor(() => {
    checkTarget();
    const root = input.closest('[data-hatch-composer-root]') || document;
    const send = control(/^(send( message)?|傳送(訊息)?|發送(訊息)?|送出|发送(消息)?)$/i, root);
    return send && !send.closest(MESSAGE) && send;
  }, 8000, '找不到 Muse 傳送按鈕，請檢查草稿。');
  checkTarget();
  if (editor() !== input || value() !== text.trim() || working()) throw new Error('Muse 輸入內容已變更，未送出。');
  const before = new Set(all(MESSAGE).map(key));
  send.click();
  return before;
}

async function nameDialog(root) {
  const input = root.querySelector('input:not([type=hidden]), textarea');
  if (!input) throw new Error(SETUP);
  setInput(input, NAME);
  const save = await waitFor(() => control(/^(save|save new chat name|create( side chat)?|rename|done|儲存|保存|保存这个聊天的新名称|建立|创建|確定|确定|重新命名|重命名|完成)$/i, root), 4000, SETUP);
  save.click();
}

async function createSideChat() {
  const create = control(/^(new side chat|create side chat|新增子對話|建立子對話|新增子聊天|新建子对话|新旁聊|新增旁聊|新建旁聊)$/i);
  if (!create || create.closest(MESSAGE) || all('[role=dialog]').find(visible)) throw new Error(SETUP);
  create.click();
  const form = await waitFor(() => all('[role=dialog]').find(visible) ||
    (location.pathname === '/thread/new' && ready()), 10000, SETUP);
  if (form instanceof Element) {
    await nameDialog(form);
    return;
  }

  // Some versions materialize a draft only after its first message. Do not
  // put any of the caller's content into an unverified or untitled thread.
  await submit(NAME, () => {
    if (location.pathname !== '/thread/new' || all(MESSAGE).length || namedRows().length) throw new Error(SETUP);
  });
  const path = await waitFor(() => rows().some(r => r.matches(ACTIVE)) &&
    all(MESSAGE).some(m => m.dataset.messageRole === 'user' && userText(m) === NAME) && threadPath(), 30000, SETUP);
  await waitFor(() => !working() && all(MESSAGE).some(m => m.dataset.messageRole === 'assistant'), 60000, SETUP);
  if (dedicated() === path) return;
  const row = rows().find(r => r.matches(ACTIVE));
  if (!row || path !== threadPath() || namedRows().length) throw new Error(SETUP);
  const more = control(/^(more thread actions|more options|更多對話動作|更多操作|更多選項|更多选项|更多对话操作|更多旁聊操作)$/i, row);
  if (more) more.click();
  else row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
  const rename = await waitFor(() => control(/^(rename( chat| thread)?|重新命名|重命名|更名)$/i), 4000, SETUP);
  if (threadPath() !== path || !row.matches(ACTIVE)) throw new Error(SETUP);
  rename.click();
  const formRoot = await waitFor(() => all('[role=dialog]').find(visible) ||
    all('input[aria-label="聊天名称"], input[aria-label="Chat name"]').find(visible)?.parentElement ||
    row.querySelector('input')?.parentElement, 5000, SETUP);
  if (threadPath() !== path) throw new Error(SETUP);
  await nameDialog(formRoot);
}

async function selectChat(pinned) {
  if (!rows().length) control(/^(open sidebar|show sidebar|展開側欄|開啟側邊欄|展开侧栏|打开侧边栏)$/i)?.click();
  await waitFor(() => rows().length, 10000, SETUP);
  if (pinned) await waitFor(() => namedRows().length, 10000, SETUP);
  if (!namedRows().length) {
    await sleep(1500); // sidebar history can arrive after the main chat
    if (!namedRows().length) await createSideChat();
  }
  const matches = await waitFor(() => namedRows().length && namedRows(), 10000, SETUP);
  if (matches.length !== 1) throw new Error('Muse 有多個「' + NAME + '」，請保留唯一名稱。');
  if (!dedicated()) matches[0].click();
  const path = await waitFor(() => ready() && dedicated(), 20000, SETUP);
  if (pinned && path !== pinned) throw new Error(SETUP);
  await sleep(800);
  guard(path);
  if (!ready()) throw new Error(SETUP);
  return path;
}

const key = row => row.dataset.messageId || row;
const normalize = text => text.replace(/\s+/g, ' ').trim();
function userText(row) {
  return normalize(row.innerText).replace(/^(?:你|您|You)[:：]\s*/i, '');
}

function replies(before, prompt) {
  const messages = all(MESSAGE);
  const last = messages.findLastIndex(m => before.has(key(m)));
  if (last < 0 && before.size) return [];
  const fresh = messages.slice(last + 1);
  const index = fresh.findIndex(m => m.dataset.messageRole === 'user' &&
    (normalize(m.innerText) === normalize(prompt) || userText(m) === normalize(prompt)));
  if (index < 0) return [];
  const result = [];
  for (const row of fresh.slice(index + 1)) {
    if (row.dataset.messageRole === 'user') break;
    if (row.dataset.messageRole === 'assistant') result.push(row);
  }
  return result;
}

function mediaButton(card) {
  return control(/^(open |開啟|查看|打開|打开|預覽|预览)/i, card);
}

// Muse may use a generic MIME type on in-memory media. Verify the file header
// before creating a download so an HTML error page can never become a video.
async function mediaFormat(blob, kind) {
  const head = String.fromCharCode(...new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
  if (kind === 'image') {
    if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
    if (head.startsWith('\xff\xd8\xff')) return 'jpg';
    if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  } else {
    if (head.slice(4, 8) === 'ftyp' && !/^(avif|heic|mif1)$/.test(head.slice(8, 12))) return 'mp4';
    if (head.startsWith('\x1a\x45\xdf\xa3')) return 'webm';
  }
  throw new Error('媒體格式不受支援。');
}

async function capture(card, kind, path) {
  const viewer = () => document.querySelector('[data-hatch-media-lightbox]');
  if (viewer()) throw new Error('請先關閉 Muse 預覽。');
  const open = mediaButton(card);
  if (!open) throw new Error('請在子對話開啟生成結果。');
  open.click();
  try {
    const source = await waitFor(() => {
      guard(path);
      const box = viewer();
      if (!box) return;
      const media = kind === 'video' ? box.querySelector('video') :
        all('img', box).filter(img => img.naturalWidth > 498 && visible(img)).sort((a,b) => b.naturalWidth - a.naturalWidth)[0];
      return media?.currentSrc || media?.src;
    }, 60000, '找不到原始媒體。');
    const url = new URL(source);
    if (!['blob:', 'https:'].includes(url.protocol) || url.origin !== location.origin) throw new Error('媒體來源不受支援。');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error('媒體讀取失敗。');
    const blob = await response.blob();
    const format = await mediaFormat(blob, kind);
    guard(path);
    const objectURL = URL.createObjectURL(blob);
    try {
      const result = await chrome.runtime.sendMessage({ action: 'saveMedia', url: objectURL, format });
      if (!result?.path) throw new Error(result?.error || '下載未完成。');
      return result.path;
    } finally {
      URL.revokeObjectURL(objectURL);
    }
  } finally {
    if (viewer()) control(/^(close|關閉|关闭)$/i, viewer())?.click();
  }
}

async function execute({ prompt, kind, pinned }) {
  const path = await selectChat(pinned);
  if (!await chrome.runtime.sendMessage({ action: 'bindThread', path })) throw new Error(SETUP);
  const text = kind === 'chat' ? prompt : (kind === 'image' ? 'Generate one image: ' : 'Generate one video: ') + prompt;
  const before = await submit(text, () => guard(path));
  let previous, changed, accepted = false;
  const start = Date.now();
  const result = await waitFor(() => {
    guard(path);
    const messages = replies(before, text);
    if (messages.length || working()) accepted = true;
    if (!accepted && Date.now() - start > 90000) throw new Error('無法確認 Muse 回覆，請先檢查子對話，避免重複提交。');
    if (messages.some(m => m.querySelector('[data-testid=assistant-response-error-notice]'))) {
      throw new Error('Muse 回報錯誤，請檢查子對話。');
    }
    if (working() || messages.some(m => m.querySelector('[aria-busy=true]') || m.matches('[aria-busy=true]'))) {
      previous = null;
      return;
    }
    const answer = messages.map(m => m.innerText.trim()).filter(Boolean).join('\n');
    const card = messages.flatMap(m => all('[data-testid="hatch-chat-attachment-presentation-' + kind + '"]', m)).at(-1);
    if (card) card.scrollIntoView({ block: 'center' });
    if (answer !== previous) {
      previous = answer;
      changed = Date.now();
    }
    if (kind === 'chat') return answer && Date.now() - changed >= 3000 && { answer };
    if (card && !card.querySelector('[data-testid=chat-video-placeholder]') && mediaButton(card)) return { answer, card };
    if (!card && answer && Date.now() - changed >= 180000) throw new Error('Muse 未回傳指定媒體。' + answer);
  }, kind === 'chat' ? 480000 : 900000, 'Muse 等候逾時，請檢查子對話，避免重複送出。');
  if (!result.card) return { text: result.answer };
  try {
    const file = await capture(result.card, kind, path);
    return { text: [result.answer, '已下載至 ' + file].filter(Boolean).join('\n') };
  } catch (error) {
    throw new Error('已找到生成結果，請檢查「' + NAME + '」與 Chrome 下載紀錄。' + error.message);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.action === 'probe') {
    reply({ site: 'muse', ready: !!ready(), dedicated: !!dedicated(), login: !editor() && !!control(/^(log in|sign in|登入)$/i) });
  } else if (message.action === 'inject' && message.site === 'muse') {
    execute(message).then(reply, e => reply({ text: 'Error: ' + e.message, isError: true }));
    return true;
  }
});
