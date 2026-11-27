export const REFRESH_MINUTES = 5;
export const LOW_PERCENT = 15;
export const REFRESH_MS = REFRESH_MINUTES * 60_000;
const REQUEST_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 500;
const RETRYABLE_HTTP = new Set([408, 500, 502, 503, 504]);

export const SOURCES = {
  codex: { title: 'ChatGPT / Codex', origin: 'https://chatgpt.com/*' },
  go: { title: 'OpenCode Go', origin: 'https://opencode.ai/*' },
};

class UsageError extends Error {
  constructor(code, diagnostic = null) {
    super(code);
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

const PLAN_LABELS = new Map([
  ['free', 'Free'], ['go', 'Go'], ['plus', 'Plus'], ['pro', 'Pro'],
  ['team', 'Team'], ['business', 'Business'], ['enterprise', 'Enterprise'], ['edu', 'Edu'],
]);

function remaining(used) {
  if (!Number.isFinite(used) || used < 0) throw new UsageError('format');
  return Math.max(0, 100 - used);
}

function periodLabel(seconds) {
  if (seconds === 604_800) return '每周额度';
  if (seconds % 86_400 === 0) return `${seconds / 86_400} 天额度`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时额度`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟额度`;
  return `${seconds} 秒额度`;
}

export function parseCodex(payload, now = Date.now()) {
  const limits = payload?.rate_limit;
  const meters = [];
  for (const [key, fallback] of [['primary_window', '主要额度'], ['secondary_window', '次要额度']]) {
    const window = limits?.[key];
    if (window == null) continue;
    const seconds = window.limit_window_seconds;
    const resetAt = Number.isFinite(window.reset_at) && window.reset_at > 0
      ? window.reset_at * 1000
      : Number.isFinite(window.reset_after_seconds) && window.reset_after_seconds >= 0
        ? now + window.reset_after_seconds * 1000
        : null;
    meters.push({
      id: key,
      label: Number.isInteger(seconds) && seconds > 0 ? periodLabel(seconds) : fallback,
      remaining: remaining(window.used_percent),
      resetAt,
    });
  }
  if (!meters.length) throw new UsageError('no-usage');
  return { plan: PLAN_LABELS.get(payload.plan_type) ?? '', meters, limited: limits.limit_reached === true };
}

export function parseGo(payload) {
  const meters = [];
  for (const [id, label] of [['rolling', '5 小时额度'], ['weekly', '每周额度'], ['monthly', '每月额度']]) {
    const meter = payload?.usage?.[id];
    const resetAt = typeof meter?.resetsAt === 'string' ? Date.parse(meter.resetsAt) : NaN;
    if (!Number.isFinite(resetAt) || !['ok', 'rate-limited'].includes(meter?.status)) {
      throw new UsageError('format');
    }
    const percent = remaining(meter.percent);
    meters.push({ id, label, remaining: meter.status === 'rate-limited' ? 0 : percent, resetAt });
  }
  return { meters, limited: meters.some(meter => meter.remaining === 0) };
}

function resetCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function resetScope(title) {
  if (typeof title !== 'string') return 'unknown';
  const weekly = /\bweekly\b|每周|周额度|周限额/i.test(title);
  const rolling = /\b5[\s-]*(?:hours?|hrs?|h)\b|5\s*小时/i.test(title);
  if ((weekly && rolling) || /\bfull\s+reset\b|完全重置/i.test(title)) return 'full';
  if (weekly) return 'weekly';
  if (rolling) return 'five-hour';
  return 'unknown';
}

export function parseBankedResets(payload) {
  const availableCount = resetCount(payload?.available_count);
  if (availableCount === null) throw new UsageError('format');

  const credits = Array.isArray(payload.credits) ? payload.credits.flatMap(credit => {
    if (credit?.status !== 'available') return [];
    const expiresAt = typeof credit.expires_at === 'string' ? Date.parse(credit.expires_at) : NaN;
    return [{ scope: resetScope(credit.title), expiresAt: Number.isFinite(expiresAt) ? expiresAt : null }];
  }) : [];
  return { availableCount, credits };
}

async function readJson(url, init, signal, stage, errors, request, attempts) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const diagnostic = { stage, phase: 'request', attempts };
  try {
    const response = await request(url, {
      ...init,
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    });
    diagnostic.phase = 'response';
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new UsageError('redirect', diagnostic);
    }
    diagnostic.status = response.status;
    if (!response.ok) {
      const fallback = response.status === 429 ? 'busy' : 'unavailable';
      throw new UsageError(errors[response.status] ?? fallback, diagnostic);
    }
    if (!response.headers.get('content-type')?.includes('json')) throw new UsageError('non-json', diagnostic);
    diagnostic.phase = 'body';
    return await response.json();
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (signal.aborted) throw error;
    const code = timeout.aborted ? 'timeout' : error instanceof SyntaxError ? 'format' : 'offline';
    throw new UsageError(code, diagnostic);
  }
}

async function getJson(url, init, signal, stage, errors, request) {
  try {
    return await readJson(url, init, signal, stage, errors, request, 1);
  } catch (error) {
    if (!(error instanceof UsageError) || signal.aborted) throw error;
    if (error.code !== 'offline' && error.code !== 'timeout' && !RETRYABLE_HTTP.has(error.diagnostic?.status)) throw error;
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    signal.throwIfAborted();
    return readJson(url, init, signal, stage, errors, request, 2);
  }
}

function parseUsage(parse, payload, stage) {
  try {
    return parse(payload);
  } catch (error) {
    if (error instanceof UsageError) error.diagnostic = { stage, phase: 'data' };
    throw error;
  }
}

export async function fetchCodex(signal, request = fetch) {
  const session = await getJson('https://chatgpt.com/api/auth/session', {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  }, signal, 'chatgpt-session', { 401: 'login', 403: 'denied' }, request);
  if (!session?.accessToken || typeof session.accessToken !== 'string') {
    throw new UsageError('login', { stage: 'chatgpt-session', phase: 'data' });
  }

  const headers = { Accept: 'application/json', Authorization: `Bearer ${session.accessToken}` };
  if (typeof session.account?.id === 'string' && session.account.id) {
    headers['ChatGPT-Account-ID'] = session.account.id;
  }
  const init = { credentials: 'include', headers };
  const errors = { 401: 'auth', 403: 'denied' };
  const [usage, bankedResets] = await Promise.allSettled([
    getJson('https://chatgpt.com/backend-api/wham/usage', init, signal, 'codex-usage', errors, request)
      .then(payload => ({
        sample: parseUsage(parseCodex, payload, 'codex-usage'),
        bankedCount: resetCount(payload?.rate_limit_reset_credits?.available_count),
      })),
    getJson('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits', init, signal, 'codex-banked-resets', errors, request)
      .then(payload => parseUsage(parseBankedResets, payload, 'codex-banked-resets')),
  ]);
  return { usage, bankedResets };
}

export async function fetchGo(key, signal, request = fetch) {
  const usage = await getJson('https://opencode.ai/inference/go/v1/usage', {
    credentials: 'omit',
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
  }, signal, 'go-usage', { 401: 'auth', 403: 'subscription' }, request);
  return parseUsage(parseGo, usage, 'go-usage');
}

export function isExpired(meter, now = Date.now()) {
  return meter.resetAt !== null && meter.resetAt <= now;
}

export function bankedResetSummary(snapshot, now = Date.now()) {
  const credits = snapshot.credits.filter(credit => credit.expiresAt === null || credit.expiresAt > now);
  const count = Math.max(0, snapshot.availableCount - (snapshot.credits.length - credits.length));
  const weeklyCredits = credits.filter(credit => credit.scope === 'weekly' || credit.scope === 'full');
  const expirations = (weeklyCredits.length ? weeklyCredits : credits)
    .map(credit => credit.expiresAt).filter(Number.isFinite);
  return {
    count,
    partial: credits.length < count || (weeklyCredits.length > 0 && credits.some(credit => credit.scope === 'unknown')),
    weeklyCount: credits.length === count && credits.every(credit => credit.scope !== 'unknown') ? weeklyCredits.length : null,
    expiresAt: count > 0 && expirations.length ? Math.min(...expirations) : null,
  };
}

export function lowestCurrent(states, now = Date.now()) {
  const remainingPercents = [];
  for (const state of Object.values(states)) {
    if (!state?.sample || state.error || now - state.sample.at > REFRESH_MS * 2) continue;
    for (const meter of state.sample.meters) {
      if (!isExpired(meter, now)) remainingPercents.push(meter.remaining);
    }
  }
  return remainingPercents.length ? Math.min(...remainingPercents) : null;
}

export function newlyLow(sample, previous) {
  return sample.meters.filter(meter => {
    if (meter.remaining > LOW_PERCENT || isExpired(meter, sample.at)) return false;
    const old = previous?.meters.find(candidate => candidate.id === meter.id);
    return !old || old.remaining > LOW_PERCENT || isExpired(old, sample.at);
  });
}
