import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bankedResetSummary, fetchCodex, fetchGo, lowestCurrent, newlyLow, parseBankedResets,
  parseCodex, parseGo, REFRESH_MS,
} from '../extension/usage.js';

const now = Date.parse('2026-11-27T12:00:00Z');
const tomorrow = now + 86_400_000;
const codexUsage = {
  plan_type: 'plus',
  rate_limit: {
    primary_window: { used_percent: 28, limit_window_seconds: 604_800, reset_at: tomorrow / 1000 },
    secondary_window: null,
  },
};
const goUsage = {
  usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map((key, i) => [key, {
    status: i === 1 ? 'rate-limited' : 'ok',
    percent: [30, 100, 55][i],
    resetsAt: new Date(tomorrow + i * 86_400_000).toISOString(),
  }])),
};
const bankedResetsUrl = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';

test('Codex labels the actual window duration and supports a single weekly window', () => {
  assert.deepEqual(parseCodex(codexUsage, now), {
    plan: 'Plus', limited: false,
    meters: [{ id: 'primary_window', label: '每周额度', remaining: 72, resetAt: tomorrow }],
  });
  const secondWindow = { used_percent: 100, limit_window_seconds: 18_000, reset_after_seconds: 600 };
  const result = parseCodex({ rate_limit: { secondary_window: secondWindow, limit_reached: true } }, now);
  assert.equal(result.limited, true);
  assert.deepEqual(result.meters[0], { id: 'secondary_window', label: '5 小时额度', remaining: 0, resetAt: now + 600_000 });
  assert.throws(() => parseCodex({ rate_limit: null }), { code: 'no-usage' });
});

test('OpenCode parses its three shared meters and rejects incomplete data', () => {
  const result = parseGo(goUsage);
  assert.equal(result.limited, true);
  assert.deepEqual(result.meters.map(meter => [meter.id, meter.remaining]), [['rolling', 70], ['weekly', 0], ['monthly', 45]]);
  assert.equal(result.meters[0].resetAt, tomorrow);
  assert.throws(() => parseGo({ usage: { rolling: goUsage.usage.rolling } }), { code: 'format' });
  assert.throws(() => parseGo({ usage: { ...goUsage.usage, monthly: { ...goUsage.usage.monthly, percent: null } } }), { code: 'format' });
});

test('Codex uses the browser session and keeps authorization on first-party requests', async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return Response.json({ accessToken: 'fixture-codex', account: { id: 'fixture-account' } });
    return Response.json(url === bankedResetsUrl ? { available_count: 0, credits: [] } : codexUsage);
  };
  const result = await fetchCodex(new AbortController().signal, request);
  assert.equal(result.usage.value.sample.plan, 'Plus');
  assert.deepEqual(result.bankedResets.value, { availableCount: 0, credits: [] });
  assert.deepEqual(calls.map(call => call.url), [
    'https://chatgpt.com/api/auth/session', 'https://chatgpt.com/backend-api/wham/usage', bankedResetsUrl,
  ]);
  assert.equal(calls[0].options.credentials, 'include');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[1].options.headers.Authorization, 'Bearer fixture-codex');
  assert.equal(calls[1].options.headers['ChatGPT-Account-ID'], 'fixture-account');
  assert.equal(calls[1].options.redirect, 'manual');
  assert.equal(calls[2].options.headers.Authorization, 'Bearer fixture-codex');
  assert.equal(calls[2].options.method, undefined);
  await assert.rejects(fetchCodex(new AbortController().signal, async () => Response.json({})), { code: 'login' });
});

test('OpenCode sends the key to the usage endpoint and distinguishes auth from eligibility errors', async () => {
  const signal = new AbortController().signal;
  const result = await fetchGo('fixture-go', signal, async (url, options) => {
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage');
    assert.equal(options.headers.Authorization, 'Bearer fixture-go');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    return Response.json(goUsage);
  });
  assert.equal(result.meters.length, 3);
  for (const [status, code] of [[401, 'auth'], [403, 'subscription'], [429, 'busy'], [503, 'unavailable']]) {
    await assert.rejects(fetchGo('fixture-go', signal, async () => new Response(null, { status })), { code });
  }
  await assert.rejects(fetchGo('fixture-go', signal, async () => { throw new TypeError('Network failed'); }), { code: 'offline' });
});

test('a disconnected session request retries before fetching Codex usage', async () => {
  const stages = [];
  const signal = new AbortController().signal;
  const result = await fetchCodex(signal, async url => {
    const stage = new URL(url).pathname;
    stages.push(stage);
    if (stages.length === 1) throw new TypeError('Connection closed');
    if (stage === '/api/auth/session') return Response.json({ accessToken: 'fixture-codex' });
    return Response.json(url === bankedResetsUrl ? { available_count: 0, credits: [] } : codexUsage);
  });
  assert.equal(result.usage.value.sample.plan, 'Plus');
  assert.deepEqual(stages, ['/api/auth/session', '/api/auth/session', '/backend-api/wham/usage', '/backend-api/wham/rate-limit-reset-credits']);
});

test('persistent and non-retryable failures identify the exact request stage', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(fetchGo('fixture-go', signal, async () => { throw new TypeError('Connection closed'); }), {
    code: 'offline', diagnostic: { stage: 'go-usage', phase: 'request', attempts: 2 },
  });

  let calls = 0;
  const result = await fetchCodex(signal, async url => {
    calls += 1;
    if (url === bankedResetsUrl) return Response.json({ available_count: 3 });
    return calls === 1 ? Response.json({ accessToken: 'fixture-codex' }) : new Response(null, { status: 401 });
  });
  assert.equal(result.usage.status, 'rejected');
  assert.equal(result.usage.reason.code, 'auth');
  assert.deepEqual(result.usage.reason.diagnostic, { stage: 'codex-usage', phase: 'response', status: 401, attempts: 1 });
  assert.deepEqual(result.bankedResets.value, { availableCount: 3, credits: [] });
  assert.equal(calls, 3);

  await assert.rejects(fetchGo('fixture-go', signal, async () => Response.redirect('https://example.test/')), {
    code: 'redirect', diagnostic: { stage: 'go-usage', phase: 'response', attempts: 1 },
  });
});

test('badge ignores expired windows, errors and old samples, but preserves genuine zero', () => {
  const state = { sample: { at: now, meters: [
    { remaining: 2, resetAt: now }, { remaining: 38, resetAt: tomorrow },
  ] } };
  assert.equal(lowestCurrent({ codex: state }, now), 38);
  assert.equal(lowestCurrent({ codex: { ...state, error: 'offline' } }, now), null);
  assert.equal(lowestCurrent({ codex: state }, now + 2 * REFRESH_MS + 1), null);
  const go = { sample: { at: now, meters: [{ remaining: 0, resetAt: tomorrow }] } };
  assert.equal(lowestCurrent({ codex: state, go }, now), 0);
});

test('banked resets show the earliest live weekly credit and distinguish missing details from zero', () => {
  const early = now + 600_000;
  const credit = (title, expiresAt, status = 'available') => ({ title, status, expires_at: new Date(expiresAt).toISOString() });
  const snapshot = parseBankedResets({ available_count: 3, credits: [
    credit('Weekly reset', tomorrow),
    credit('5-hour reset', now + 60_000),
    credit('Full reset (Weekly + 5 hr)', early),
    credit('Weekly reset', now + 10, 'redeemed'),
  ] });
  const summary = bankedResetSummary(snapshot, now);
  assert.equal(summary.count, 3);
  assert.equal(summary.weeklyCount, 2);
  assert.equal(summary.expiresAt, early);
  assert.equal(bankedResetSummary(snapshot, early).expiresAt, tomorrow);
  assert.equal(bankedResetSummary(snapshot, tomorrow).weeklyCount, 0);

  const countOnly = bankedResetSummary(parseBankedResets({ available_count: 2 }), now);
  assert.equal(countOnly.partial, true);
  assert.equal(countOnly.weeklyCount, null);
  assert.equal(countOnly.expiresAt, null);
  assert.throws(() => parseBankedResets({}), { code: 'format' });
});

test('Codex usage retains the banked count when the reset detail endpoint fails', async () => {
  const result = await fetchCodex(new AbortController().signal, async url => {
    if (url.endsWith('/session')) return Response.json({ accessToken: 'fixture-codex' });
    if (url === bankedResetsUrl) return new Response(null, { status: 429 });
    return Response.json({ ...codexUsage, rate_limit_reset_credits: { available_count: 4 } });
  });
  assert.equal(result.usage.value.bankedCount, 4);
  assert.equal(result.bankedResets.reason.code, 'busy');
});

test('alerts on entering the low range and on an already low window in a new period', () => {
  const meter = { id: 'rolling', remaining: 15, resetAt: tomorrow };
  const current = { at: now, meters: [meter] };
  assert.deepEqual(newlyLow(current, null), [meter]);
  assert.deepEqual(newlyLow(current, { meters: [{ ...meter, remaining: 16 }] }), [meter]);
  assert.deepEqual(newlyLow(current, { meters: [{ ...meter, resetAt: now }] }), [meter]);
  assert.deepEqual(newlyLow(current, { meters: [meter] }), []);
  assert.deepEqual(newlyLow(current, { meters: [{ ...meter, resetAt: null }] }), []);
});
