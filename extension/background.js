import {
  fetchCodex, fetchGo, LOW_PERCENT, lowestCurrent, newlyLow, REFRESH_MINUTES, REFRESH_MS, SOURCES,
} from './usage.js';

const ALARM = 'refresh-usage';
const STATE_KEYS = { codex: 'codexState', go: 'goState' };
const SOURCE_IDS = Object.keys(SOURCES);
const STORAGE_KEYS = ['codexEnabled', 'goKey', ...Object.values(STATE_KEYS)];
const CACHEABLE_ERRORS = new Set(['offline', 'timeout', 'busy', 'unavailable', 'redirect', 'non-json']);
const runs = new Map();
let writeQueue = Promise.resolve();

function serialize(operation) {
  const result = writeQueue.then(operation);
  writeQueue = result.catch(() => {});
  return result;
}

function hasSourceAccess(id) {
  return chrome.permissions.contains({ origins: [SOURCES[id].origin] });
}

function hasNotifications() {
  return chrome.permissions.contains({ permissions: ['notifications'] });
}

function configured(id, settings) {
  return id === 'codex' ? settings.codexEnabled === true : Boolean(settings.goKey);
}

async function getView() {
  const [settings, notifications] = await Promise.all([chrome.storage.local.get(STORAGE_KEYS), hasNotifications()]);
  return {
    notifications,
    sources: Object.fromEntries(SOURCE_IDS.map(id => [id, {
      configured: configured(id, settings),
      state: settings[STATE_KEYS[id]] ?? null,
    }])),
  };
}

async function syncBadge() {
  const states = await chrome.storage.local.get(Object.values(STATE_KEYS));
  const percent = lowestCurrent(states);
  await Promise.all([
    chrome.action.setBadgeText({ text: percent === null ? '' : `${Math.round(percent)}%` }),
    chrome.action.setBadgeBackgroundColor({ color: percent !== null && percent <= LOW_PERCENT ? '#a33a29' : '#2356c8' }),
    chrome.action.setBadgeTextColor({ color: '#ffffff' }),
    chrome.action.setTitle({ title: percent === null ? '订阅额度' : `订阅额度 · 最低剩余 ${Math.round(percent)}%` }),
  ]);
}

async function notify(id, sample, previous) {
  const meters = newlyLow(sample, previous);
  if (!meters.length || !await hasNotifications()) return;
  await chrome.notifications.create(`low-${id}`, {
    type: 'basic',
    iconUrl: 'icons/extension-128.png',
    title: `${SOURCES[id].title} 额度偏低`,
    message: meters.map(meter => `${meter.label}剩余 ${Math.round(meter.remaining)}%`).join('，'),
  });
}

function refreshSource(id, force) {
  const active = runs.get(id);
  if (active) {
    active.force ||= force;
    return active.promise;
  }

  const run = { controller: new AbortController(), force };
  runs.set(id, run);
  run.promise = (async () => {
    const key = STATE_KEYS[id];
    const settings = await chrome.storage.local.get(STORAGE_KEYS);
    if (!configured(id, settings) || run.controller.signal.aborted) return;
    const previous = settings[key];
    if (!run.force && previous && Date.now() - previous.checkedAt < REFRESH_MS &&
      (id !== 'codex' || Object.hasOwn(previous, 'banked'))) return;

    let usage;
    let banked = null;
    let error = null;
    let diagnostic = null;
    try {
      if (!await hasSourceAccess(id)) {
        error = 'permission';
      } else if (id === 'codex') {
        const result = await fetchCodex(run.controller.signal);
        if (result.bankedResets.status === 'fulfilled') {
          banked = { sample: result.bankedResets.value, error: null };
        } else {
          const fallbackCount = result.usage.value?.bankedCount;
          banked = {
            sample: Number.isInteger(fallbackCount) ? { availableCount: fallbackCount, credits: [] } : null,
            error: result.bankedResets.reason.code ?? 'unavailable',
            diagnostic: result.bankedResets.reason.diagnostic ?? null,
          };
        }
        if (result.usage.status === 'rejected') throw result.usage.reason;
        usage = result.usage.value.sample;
      } else {
        usage = await fetchGo(settings.goKey, run.controller.signal);
      }
    } catch (failure) {
      error = typeof failure.code === 'string' ? failure.code : 'unavailable';
      diagnostic = failure.diagnostic ?? null;
    }

    await serialize(async () => {
      if (runs.get(id) !== run) return;
      if (!await hasSourceAccess(id)) {
        error = 'permission';
        diagnostic = null;
        banked = null;
      }
      const checkedAt = Date.now();
      const sample = error ? (CACHEABLE_ERRORS.has(error) ? previous?.sample ?? null : null) : { ...usage, at: checkedAt };
      const state = { checkedAt, sample, error, diagnostic };
      if (id === 'codex') state.banked = banked;
      await chrome.storage.local.set({ [key]: state });
      await syncBadge();
      if (!error) await notify(id, sample, previous?.sample).catch(() => {});
    });
  })().finally(() => {
    if (runs.get(id) === run) runs.delete(id);
  });
  return run.promise;
}

async function refreshAll(force = false) {
  await Promise.all(SOURCE_IDS.map(id => refreshSource(id, force)));
}

function configure(id, value) {
  return serialize(async () => {
    runs.get(id)?.controller.abort();
    runs.delete(id);
    const configKey = id === 'codex' ? 'codexEnabled' : 'goKey';
    await chrome.storage.local.set({ [configKey]: value, [STATE_KEYS[id]]: null });
    await syncBadge();
  });
}

async function ensureAlarm() {
  if (!await chrome.alarms.get(ALARM)) {
    await chrome.alarms.create(ALARM, { periodInMinutes: REFRESH_MINUTES });
  }
}

async function start() {
  await Promise.all([
    ensureAlarm(),
    chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
    serialize(syncBadge),
  ]);
  await refreshAll();
}

function logExtensionError() {
  console.warn('订阅额度：后台操作失败。');
}

async function handle(message) {
  switch (message?.type) {
    case 'view':
      await ensureAlarm();
      break;
    case 'refresh':
      await refreshAll(message.force === true);
      break;
    case 'set-codex':
      if (typeof message.enabled !== 'boolean') throw new Error('Invalid setting');
      await configure('codex', message.enabled);
      if (message.enabled) await refreshSource('codex', true);
      break;
    case 'set-go': {
      const key = typeof message.key === 'string' ? message.key.trim() : '';
      if (!key || !/^[\x21-\x7e]{1,1024}$/.test(key)) return { error: 'invalid-key' };
      await configure('go', key);
      await refreshSource('go', true);
      break;
    }
    case 'clear-go':
      await configure('go', null);
      break;
    default:
      return { error: 'internal' };
  }
  return { view: await getView() };
}

chrome.runtime.onInstalled.addListener(() => { void start().catch(logExtensionError); });
chrome.runtime.onStartup.addListener(() => { void start().catch(logExtensionError); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) void refreshAll(true).catch(logExtensionError);
});
chrome.permissions.onRemoved.addListener(({ origins }) => {
  if (origins?.length) void refreshAll(true).catch(logExtensionError);
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const page = sender.url?.split('#')[0];
  if (page !== chrome.runtime.getURL('popup.html') && page !== chrome.runtime.getURL('settings.html')) return false;
  handle(message).then(respond, () => respond({ error: 'internal' }));
  return true;
});
