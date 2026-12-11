import type { RepeatMode } from '../features/player/PlayerStore';
import { ApiError, BASE_URL } from './api';
import { recordCommandHeaders, recordPlaybackTiming, startCommandTiming } from './playbackTiming';

export type DevicePlatform = 'browser' | 'telegram';

export interface PlaybackDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  lastSeenAt: number;
  online: boolean;
}

export interface DeviceCredentials {
  deviceId: string;
  deviceKey: string;
}

export interface PlaybackReport {
  trackId: number;
  version: number;
  position: number;
  sampledAtServerTime: number;
}

export interface PlaybackSnapshot {
  serverTime: number;
  confirmsOwnerPresence?: boolean;
  ownerPresence?: { deviceId: string; ownerEpoch: string; observedDeviceIds: string[] };
  session: {
    version: number;
    timelineRevision?: string | null;
    ownerEpoch?: string | null;
    activeDeviceId: string | null;
    pendingDeviceId: string | null;
    leaseUntil: number | null;
    trackId: number | null;
    queue: number[];
    queueIndex: number;
    nextTrackId?: number | null;
    previousTrackId?: number | null;
    endedTrackId?: number | null;
    playing: boolean;
    position: number;
    anchorPosition?: number;
    positionAt?: number;
    duration: number | null;
    shuffle: boolean;
    repeat: RepeatMode;
  };
  devices: PlaybackDevice[];
}

export type PlaybackCommand =
  | { type: 'play'; trackId?: number; queue?: number[]; position?: number; freshStart?: boolean }
  | { type: 'pause' | 'release'; position?: number }
  | { type: 'seek'; position: number; seekId?: string }
  | { type: 'next' }
  | { type: 'previous'; skipRestart?: boolean }
  | { type: 'ended'; trackId: number }
  | { type: 'setShuffle'; shuffle: boolean }
  | { type: 'setRepeat'; repeat: RepeatMode }
  | { type: 'transfer'; targetDeviceId: string };

export class PlaybackApiError extends ApiError {
  constructor(status: number, message: string, readonly snapshot?: PlaybackSnapshot) {
    super(status, message);
  }
}

async function fetchPlayback(path: string, token: string, init: RequestInit, onHeaders?: (response: Response) => void) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const result = await fetch(`${BASE_URL}/playback${path}`, { cache: 'no-store', ...init, headers });
  onHeaders?.(result);
  if (!result.ok) {
    const body = await result.json().catch(() => null);
    throw new PlaybackApiError(result.status, body?.error ?? `API error ${result.status}`, body?.snapshot);
  }
  return result;
}

export function playbackApi(token: string, credentials: DeviceCredentials) {
  async function post(path: string, payload: object, signal?: AbortSignal, keepalive?: boolean, type?: PlaybackCommand['type']) {
    const startedAt = type ? startCommandTiming(type) : undefined;
    const result = await fetchPlayback(path, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...credentials, ...payload }),
      signal,
      keepalive,
    }, type && startedAt !== undefined ? response => recordCommandHeaders(type, startedAt, response) : undefined);
    const decodeStarted = type ? performance.now() : undefined;
    const snapshot = await result.json() as PlaybackSnapshot;
    if (type && decodeStarted !== undefined) recordPlaybackTiming('command-decode-' + type, decodeStarted);
    return snapshot;
  }

  return {
    register: (name: string, platform: DevicePlatform, signal: AbortSignal) =>
      post('/devices', { name, platform, supportsOwnerEpoch: true }, signal),
    heartbeat: (signal: AbortSignal, options: {
      report?: PlaybackReport; waitForHandoff?: boolean; ownerEpoch?: string | null; observedDeviceIds?: string[];
    } = {}) =>
      post('/heartbeat', options, signal),
    command: (expectedVersion: number, command: PlaybackCommand, options: {
      signal?: AbortSignal; keepalive?: boolean; ownerEpoch?: string | null;
    } = {}) => post('/command', { expectedVersion, command, ownerEpoch: options.ownerEpoch }, options.signal, options.keepalive, command.type),
    acknowledge: (expectedVersion: number, position: number | undefined, signal: AbortSignal, ownerEpoch?: string | null) =>
      post('/ack', { expectedVersion, position, ownerEpoch }, signal),
    detach: (expectedVersion: number | undefined, position: number | undefined, ownerEpoch?: string | null) =>
      post('/detach', { expectedVersion, position, ownerEpoch }, undefined, true),
    session: async (signal: AbortSignal) => {
      const result = await fetchPlayback('/session', token, { signal });
      return result.json() as Promise<PlaybackSnapshot>;
    },
    events: (signal: AbortSignal, onSnapshot: (snapshot: PlaybackSnapshot) => void, onActivity: () => void) =>
      readPlaybackEvents(token, signal, onSnapshot, onActivity),
  };
}

async function readPlaybackEvents(
  token: string,
  signal: AbortSignal,
  onSnapshot: (snapshot: PlaybackSnapshot) => void,
  onActivity: () => void,
) {
  const result = await fetchPlayback('/events', token, { signal, headers: { Accept: 'text/event-stream' } });
  if (!result.body || !result.headers.get('Content-Type')?.includes('text/event-stream')) {
    throw new Error('Playback events unavailable');
  }
  const reader = result.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      onActivity();
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) {
        const fields = event.split(/\r?\n/);
        if (!fields.some((field) => field.startsWith('event:') && field.slice(6).trim() === 'session')) continue;
        const data = fields.filter((field) => field.startsWith('data:')).map((field) => field.slice(5).trimStart());
        if (data.length) onSnapshot(JSON.parse(data.join('\n')) as PlaybackSnapshot);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
