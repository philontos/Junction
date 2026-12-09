// Account limits come from native control APIs, never from transcript token totals.
export type AgentQuotaWindow = {
  id: string; label: string; scope?: string; usedPercent: number | null; resetsAt: string | null;
};
export type AgentQuota = {
  state: 'available' | 'unavailable' | 'error'; windows: AgentQuotaWindow[]; checkedAt?: string;
};
const count = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const iso = (value: unknown): string | null => {
  const time = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value * 1000 : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;
};
const duration = (minutes: unknown) => {
  const value = count(minutes);
  if (!value) return '窗口时长未提供';
  if (value % 1440 === 0) return `${value / 1440} 天`;
  if (value % 60 === 0) return `${value / 60} 小时`;
  return `${value} 分钟`;
};
const result = (windows: AgentQuotaWindow[]): AgentQuota => ({ state: windows.length ? 'available' : 'unavailable', windows, checkedAt: new Date().toISOString() });

export function codexQuota(data: any): AgentQuota {
  const buckets = Object.entries(data?.rateLimitsByLimitId || {});
  if (!buckets.length && data?.rateLimits) buckets.push([data.rateLimits.limitId || 'codex', data.rateLimits]);
  const windows: AgentQuotaWindow[] = [];
  for (const [id, bucket] of buckets as Array<[string, any]>) {
    for (const key of ['primary', 'secondary']) {
      const window = bucket?.[key];
      if (window) windows.push({ id: `${id}:${key}`, label: duration(window.windowDurationMins),
        scope: bucket.limitName || bucket.limitId || id, usedPercent: count(window.usedPercent), resetsAt: iso(window.resetsAt) });
    }
  }
  return result(windows);
}

export function claudeQuota(data: any): AgentQuota {
  if (data?.rate_limits_available !== true || !data.rate_limits) return result([]);
  const labels: Record<string, string> = { five_hour: '5 小时', seven_day: '7 天', seven_day_oauth_apps: '7 天 · OAuth 应用',
    seven_day_opus: '7 天 · Opus', seven_day_sonnet: '7 天 · Sonnet' };
  const windows: AgentQuotaWindow[] = [];
  for (const [key, window] of Object.entries(data.rate_limits) as Array<[string, any]>) {
    if (!window) continue;
    if (key === 'model_scoped' && Array.isArray(window)) {
      for (const [index, model] of window.entries()) windows.push({ id: `${key}:${index}`, label: `7 天 · ${model.display_name}`,
        usedPercent: count(model.utilization), resetsAt: iso(model.resets_at) });
    } else if (key === 'extra_usage') {
      if (window.is_enabled) windows.push({ id: key, label: '额外用量', usedPercent: count(window.utilization), resetsAt: null });
    } else if (!Array.isArray(window) && typeof window === 'object' && ('utilization' in window || 'resets_at' in window)) {
      windows.push({ id: key, label: labels[key] || key, usedPercent: count(window.utilization), resetsAt: iso(window.resets_at) });
    }
  }
  return result(windows);
}

// A slow/unavailable quota service must not hide ordinary session status. No
// retry or cached percentage: a failed refresh must not look like a fresh quota.
export async function readQuota(read: () => Promise<AgentQuota>): Promise<AgentQuota> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<AgentQuota>((_, reject) => { timer = setTimeout(() => reject(new Error('quota timeout')), 5000); })]);
  } catch { return { state: 'error', windows: [] }; }
  finally { clearTimeout(timer); }
}
