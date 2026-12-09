import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexQuota, claudeQuota, readQuota } from './quota.js';

test('Codex keeps native windows and buckets; missing percentages never become unused quota', () => {
  const quota = codexQuota({ rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300 } }, rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 25, windowDurationMins: 10080 } },
    custom: { limitName: 'Custom pool', primary: { usedPercent: null, windowDurationMins: 15 },
      secondary: { usedPercent: NaN, windowDurationMins: null } },
  } });
  assert.equal(quota.state, 'available');
  assert.deepEqual(quota.windows.map(w => [w.label, w.scope, w.usedPercent]), [
    ['5 小时', 'codex', 0], ['7 天', 'codex', 25], ['15 分钟', 'Custom pool', null], ['窗口时长未提供', 'Custom pool', null],
  ]);
  assert.equal(quota.windows[0].resetsAt, new Date(1800000000000).toISOString());
  assert.equal(quota.windows[1].resetsAt, null);
  assert.equal(codexQuota({ rateLimits: { primary: { usedPercent: 60, windowDurationMins: 60 } } }).windows[0].label, '1 小时');
  assert.equal(codexQuota({}).state, 'unavailable');
});

test('Claude reports only returned windows, per-model labels and explicit extra usage', () => {
  const quota = claudeQuota({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 20, resets_at: '2026-12-10T10:00:00Z' },
    seven_day: { utilization: null, resets_at: null }, seven_day_sonnet: null,
    model_scoped: [{ display_name: 'Server model', utilization: 40, resets_at: null }],
    future_window: { utilization: 0, resets_at: 'invalid' }, extra_usage: { is_enabled: false, utilization: 80 },
  } });
  assert.deepEqual(quota.windows.map(w => [w.label, w.usedPercent]), [
    ['5 小时', 20], ['7 天', null], ['7 天 · Server model', 40], ['future_window', 0],
  ]);
  assert.equal(quota.windows[0].resetsAt, '2026-12-10T10:00:00.000Z');
  assert.equal(quota.windows[3].resetsAt, null);
  assert.deepEqual(claudeQuota({ rate_limits_available: false, rate_limits: null }).windows, []);
  assert.equal(claudeQuota({ rate_limits_available: true, rate_limits: null }).state, 'unavailable');
});

test('quota failure and timeout are reported without caching or retrying a stale percentage', async t => {
  const failed = await readQuota(async () => { throw Error('unavailable'); });
  assert.deepEqual(failed, { state: 'error', windows: [] });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const pending = readQuota(() => { calls++; return new Promise(() => {}); });
  t.mock.timers.tick(5001);
  assert.deepEqual(await pending, { state: 'error', windows: [] });
  assert.equal(calls, 1);
});
