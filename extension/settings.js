import { SOURCES } from './usage.js';
import { errorMessage, request } from './ui.js';

const connect = document.querySelector('#connect');
const disconnect = document.querySelector('#disconnect');
const save = document.querySelector('#save-key');
const clear = document.querySelector('#clear-key');
const input = document.querySelector('#go-key');
const notifications = document.querySelector('#notifications');
let view;
let pending = '';

function feedback(id, text, error = false) {
  const element = document.getElementById(`${id}-feedback`);
  element.textContent = text;
  element.hidden = !text;
  element.dataset.tone = error ? 'low' : 'good';
}

function render() {
  const codex = view?.sources.codex;
  const go = view?.sources.go;
  const ready = Boolean(view) && !pending;
  connect.disabled = !ready;
  disconnect.disabled = !ready;
  save.disabled = !ready;
  clear.disabled = !ready;
  input.disabled = !ready;
  notifications.disabled = !ready;
  disconnect.hidden = !codex?.configured;
  clear.hidden = !go?.configured;
  connect.textContent = pending === 'codex' ? '处理中…' : codex?.configured ? '重新连接' : '连接 ChatGPT';
  save.textContent = pending === 'go' ? '处理中…' : '保存并验证';
  input.placeholder = go?.configured ? '粘贴新密钥以替换' : '粘贴 OpenCode API Key';
  notifications.textContent = view?.notifications ? '关闭提醒' : '开启提醒';
  notifications.setAttribute('aria-pressed', String(Boolean(view?.notifications)));

  if (!view) return;
  for (const id of ['codex', 'go']) {
    const source = view.sources[id];
    const status = document.getElementById(`${id}-state`);
    status.textContent = source.state?.error ? '未同步' : source.state?.sample ? '已同步'
      : source.configured ? '待同步' : id === 'codex' ? '未连接' : '未配置';
    status.dataset.tone = source.state?.error ? 'low' : source.state?.sample ? 'good' : 'muted';
  }
  const notifyStatus = document.querySelector('#notify-state');
  notifyStatus.textContent = view.notifications ? '已开启' : '已关闭';
  notifyStatus.dataset.tone = view.notifications ? 'good' : 'muted';
}

async function run(id, operation) {
  if (pending) return;
  pending = id;
  feedback(id, '');
  render();
  try {
    await operation();
  } catch (error) {
    const errors = {
      permission: 'Chrome 未授予访问权限。请重试。',
      'invalid-key': '密钥格式无效，请检查是否完整且没有空格。',
      notification: 'Chrome 未授予通知权限。',
    };
    feedback(id, errors[error.message] ?? '设置未完成，请重试。', true);
  } finally {
    pending = '';
    render();
  }
}

function sourceFeedback(id, success) {
  const state = view.sources[id].state;
  feedback(id, state?.error ? errorMessage(id, state.error, state.diagnostic) : success, Boolean(state?.error));
}

async function grantSource(id) {
  if (!await chrome.permissions.request({ origins: [SOURCES[id].origin] })) throw new Error('permission');
}

connect.addEventListener('click', () => void run('codex', async () => {
  await grantSource('codex');
  view = await request({ type: 'set-codex', enabled: true });
  sourceFeedback('codex', 'ChatGPT 已连接，额度已同步。');
}));

disconnect.addEventListener('click', () => void run('codex', async () => {
  view = await request({ type: 'set-codex', enabled: false });
  await chrome.permissions.remove({ origins: [SOURCES.codex.origin] });
  feedback('codex', '已断开连接。');
}));

document.querySelector('#go-form').addEventListener('submit', event => {
  event.preventDefault();
  const key = input.value.trim();
  void run('go', async () => {
    if (!/^[\x21-\x7e]{1,1024}$/.test(key)) throw new Error('invalid-key');
    await grantSource('go');
    view = await request({ type: 'set-go', key });
    input.value = '';
    sourceFeedback('go', '密钥已保存，额度已同步。');
  });
});

clear.addEventListener('click', () => void run('go', async () => {
  view = await request({ type: 'clear-go' });
  input.value = '';
  await chrome.permissions.remove({ origins: [SOURCES.go.origin] });
  feedback('go', '已移除密钥。');
}));

notifications.addEventListener('click', () => void run('notify', async () => {
  const permission = { permissions: ['notifications'] };
  if (view.notifications) {
    await chrome.permissions.remove(permission);
  } else if (!await chrome.permissions.request(permission)) {
    throw new Error('notification');
  }
  view = await request({ type: 'view' });
}));

render();
try {
  view = await request({ type: 'view' });
  render();
  for (const id of ['codex', 'go']) {
    if (view.sources[id].state?.error) sourceFeedback(id, '');
  }
} catch {
  const error = document.querySelector('#settings-error');
  error.textContent = '扩展后台未就绪，请重新打开设置。';
  error.hidden = false;
}
