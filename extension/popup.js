import { bankedResetSummary, isExpired, LOW_PERCENT, REFRESH_MS } from './usage.js';
import { errorMessage, request } from './ui.js';

const refreshButton = document.querySelector('#refresh');
const message = document.querySelector('#message');
const meterTemplate = document.querySelector('#meter-template');
const bankedReset = document.querySelector('#codex-banked-reset');
const bankedCount = bankedReset.querySelector('[data-banked-count]');
const bankedExpiry = bankedReset.querySelector('[data-banked-expiry]');
const bankedTime = bankedReset.querySelector('[data-banked-time]');
const bankedRemaining = bankedReset.querySelector('[data-banked-remaining]');
const sourceIds = ['codex', 'go'];
const setupLabels = { codex: '连接 ChatGPT', go: '配置 API Key' };
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const shortDateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
let view;
let refreshing = false;
let visibleMeters = [];

function setMessage(text) {
  message.textContent = text;
  message.hidden = !text;
}

function setupLink(id, label = setupLabels[id]) {
  const link = document.createElement('a');
  link.href = `settings.html#${id}`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.className = 'setup-link';
  link.textContent = label;
  return link;
}

function timeUntil(resetAt, now) {
  const minutes = Math.floor((resetAt - now) / 60_000);
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} 天 ${Math.floor(minutes % 1440 / 60)} 小时`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  if (minutes === 0) return '不到 1 分钟';
  return `${minutes} 分钟`;
}

function updateBankedReset(now) {
  const source = view?.sources.codex;
  bankedReset.hidden = !source?.configured;
  if (bankedReset.hidden) return;

  const banked = source.state?.banked;
  const result = banked?.sample ? bankedResetSummary(banked.sample, now) : null;
  const count = result?.weeklyCount ?? result?.count;
  const stale = Boolean(result && now - source.state.checkedAt > REFRESH_MS * 2);

  bankedReset.dataset.tone = result && !stale ? 'normal' : 'muted';
  bankedCount.textContent = count ?? '—';
  if (banked?.error) {
    bankedReset.title = errorMessage('codex', banked.error, banked.diagnostic);
  } else if (stale) {
    bankedReset.title = '上次同步的重置次数';
  } else {
    bankedReset.removeAttribute('title');
  }

  bankedExpiry.hidden = !(count > 0);
  if (bankedExpiry.hidden) return;
  const { expiresAt } = result;
  bankedTime.removeAttribute('title');
  if (expiresAt === null) {
    bankedTime.textContent = '—';
    bankedRemaining.textContent = '—';
    return;
  }

  const detail = result.partial ? '（按已同步的重置记录）' : '';
  bankedTime.title = `${dateFormat.format(expiresAt)}${detail}`;
  bankedTime.textContent = `${shortDateFormat.format(expiresAt)} ${timeFormat.format(expiresAt)}`;
  bankedRemaining.textContent = timeUntil(expiresAt, now).replaceAll(' ', '');
}

function updateTimes() {
  const now = Date.now();
  updateBankedReset(now);
  for (const { row, meter, stale } of visibleMeters) {
    const expired = isExpired(meter, now);
    const number = row.querySelector('.quota-number');
    const progress = row.querySelector('.quota-progress');
    const reset = row.querySelector('.quota-reset');
    row.dataset.tone = stale || expired ? 'muted' : meter.remaining <= LOW_PERCENT ? 'low' : 'normal';
    number.textContent = expired ? '—' : `${Math.round(meter.remaining)}%`;
    progress.value = expired ? 0 : meter.remaining;
    progress.hidden = expired;
    if (meter.resetAt === null) {
      reset.textContent = '重置时间未提供';
    } else {
      const time = timeFormat.format(meter.resetAt);
      const date = shortDateFormat.format(meter.resetAt);
      const localTime = date === shortDateFormat.format(now) ? time : `${date} ${time}`;
      reset.textContent = expired ? '已到重置时间 · 等待同步' : `${timeUntil(meter.resetAt, now)}后重置 · ${localTime}`;
      reset.title = dateFormat.format(meter.resetAt);
    }
  }
}

function renderSource(id, source, now) {
  const section = document.getElementById(id);
  const status = section.querySelector('[data-status]');
  const content = section.querySelector('[data-content]');
  const updated = section.querySelector('[data-updated]');
  const plan = section.querySelector('[data-plan]');
  const { state, configured } = source;
  const sample = state?.sample;
  const error = state?.error;
  const stale = Boolean(error || (sample && now - sample.at > REFRESH_MS * 2));

  content.replaceChildren();
  updated.textContent = '';
  updated.removeAttribute('title');
  if (plan) plan.textContent = sample?.plan ? `ChatGPT ${sample.plan} · Codex 剩余额度` : 'ChatGPT 订阅 · Codex 剩余额度';

  if (sample) {
    const current = sample.meters.filter(meter => !isExpired(meter, now));
    const low = current.some(meter => meter.remaining <= LOW_PERCENT);
    const limited = current.length > 0 && (sample.limited || current.some(meter => meter.remaining === 0));
    if (id !== 'codex' || stale) {
      const caption = document.createElement('p');
      caption.className = 'reading-label';
      caption.textContent = stale ? '上次同步的剩余额度' : '剩余额度';
      content.append(caption);
    }
    for (const meter of sample.meters) {
      const row = meterTemplate.content.firstElementChild.cloneNode(true);
      row.querySelector('.quota-label').textContent = meter.label;
      row.querySelector('.quota-progress').setAttribute('aria-label', `${meter.label}剩余百分比`);
      content.append(row);
      visibleMeters.push({ row, meter, stale });
    }
    status.textContent = stale ? '缓存' : !current.length ? '待同步' : limited ? '已达上限' : low ? '额度偏低' : '已同步';
    status.dataset.tone = stale || !current.length ? 'muted' : limited || low ? 'low' : 'good';
    updated.textContent = `更新于 ${timeFormat.format(sample.at)}`;
    updated.title = dateFormat.format(sample.at);
  } else {
    status.textContent = error ? '未同步' : configured ? '待同步' : id === 'codex' ? '未连接' : '未配置';
    status.dataset.tone = error ? 'low' : 'muted';
  }

  if (!sample || error) {
    const note = document.createElement('p');
    note.className = 'source-message';
    if (error) {
      note.textContent = errorMessage(id, error, state.diagnostic);
    } else if (configured) {
      note.textContent = '正在查询用量…';
    } else {
      note.textContent = id === 'codex' ? '使用当前浏览器的 ChatGPT 登录查询。' : '添加订阅的 API Key 后查看用量。';
    }
    content.append(note);
  }

  if (!configured || error === 'permission' || (id === 'go' && ['auth', 'subscription'].includes(error))) {
    content.append(setupLink(id, configured && id === 'go' ? '更新配置' : undefined));
  }
  if (id === 'codex' && ['login', 'auth'].includes(error)) {
    const signIn = document.createElement('a');
    signIn.href = 'https://chatgpt.com/';
    signIn.target = '_blank';
    signIn.rel = 'noopener noreferrer';
    signIn.className = 'setup-link';
    signIn.textContent = '打开 ChatGPT';
    content.append(signIn);
  }
}

function render() {
  refreshButton.disabled = refreshing || !sourceIds.some(id => view?.sources[id].configured);
  refreshButton.dataset.busy = String(refreshing);
  refreshButton.querySelector('span').textContent = refreshing ? '刷新中…' : '刷新';
  if (!view) return;
  visibleMeters = [];
  const now = Date.now();
  for (const id of sourceIds) renderSource(id, view.sources[id], now);
  updateTimes();
}

async function refresh(force) {
  refreshing = true;
  setMessage('');
  render();
  try {
    view = await request({ type: 'refresh', force });
  } catch {
    setMessage('刷新未完成，请重试。');
  } finally {
    refreshing = false;
    render();
  }
}

async function readView() {
  view = await request({ type: 'view' });
  render();
}

refreshButton.addEventListener('click', () => { void refresh(true); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && !refreshing) void readView().catch(() => setMessage('读取本地状态失败。'));
});
setInterval(updateTimes, 15_000);

try {
  await readView();
  const now = Date.now();
  if (sourceIds.some(id => {
    const { configured, state } = view.sources[id];
    return configured && (!state || now - state.checkedAt >= REFRESH_MS ||
      (id === 'codex' && !Object.hasOwn(state, 'banked')));
  })) void refresh(false);
} catch {
  setMessage('扩展后台未就绪，请重新打开弹窗。');
}
