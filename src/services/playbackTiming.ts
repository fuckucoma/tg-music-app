import type { PlaybackCommand } from './playback';

const serverPhases = new Set(['auth', 'device', 'tx', 'catalog', 'session-lock', 'actor', 'write', 'snapshot', 'total']);

export function recordPlaybackTiming(name: string, start: number, end?: number) {
  const entry = 'playback:' + name;
  try {
    performance.clearMeasures(entry);
    performance.measure(entry, { start, end });
  } catch {
    // Older WebViews may not implement User Timing options.
  }
}

function recordDuration(name: string, duration: number, receivedAt: number) {
  const entry = 'playback:' + name;
  try {
    performance.clearMeasures(entry);
    performance.measure(entry, { start: Math.max(0, receivedAt - duration), duration });
  } catch {
    // Diagnostics must not change playback.
  }
}

export function startCommandTiming(type: PlaybackCommand['type']) {
  const startedAt = performance.now();
  // Never reuse measurements from a previous request after a timeout.
  try {
    for (const phase of serverPhases) performance.clearMeasures('playback:server-' + type + '-' + phase);
    for (const stage of ['headers', 'decode', 'outside-api']) {
      performance.clearMeasures('playback:command-' + stage + '-' + type);
    }
  } catch { /* Optional User Timing support. */ }
  return startedAt;
}

export function recordCommandHeaders(type: PlaybackCommand['type'], startedAt: number, response: Response) {
  const receivedAt = performance.now();
  recordPlaybackTiming('command-headers-' + type, startedAt, receivedAt);
  let total: number | undefined;
  for (const part of (response.headers.get('Server-Timing') ?? '').split(',')) {
    const match = /^([a-z-]+);dur=(\d+(?:\.\d+)?)$/.exec(part.trim());
    if (!match || !serverPhases.has(match[1])) continue;
    const duration = Number(match[2]);
    if (duration > 120_000) continue;
    recordDuration('server-' + type + '-' + match[1], duration, receivedAt);
    if (match[1] === 'total') total = duration;
  }
  if (total !== undefined) {
    // This also contains proxies, preflight, Render startup and serialization.
    // It isn't a pure network round-trip measurement.
    recordDuration('command-outside-api-' + type, Math.max(0, receivedAt - startedAt - total), receivedAt);
  }
}
