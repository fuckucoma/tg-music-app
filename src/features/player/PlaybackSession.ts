import { ApiError, getTracksByIds } from '../../services/api';
import {
  playbackApi, PlaybackApiError,
  type DeviceCredentials, type DevicePlatform, type PlaybackCommand, type PlaybackDevice, type PlaybackSnapshot,
} from '../../services/playback';
import type { PlayerStatus, Track } from '../../types/track';
import { recordPlaybackTiming } from '../../services/playbackTiming';
import { AudioEngine, preloadAudio, unloadAudio } from './AudioEngine';
import { newPlaybackId } from './deviceIdentity';
import { createPlaybackProgress } from './PlaybackProgress';
import type { RepeatMode } from './PlayerStore';

const activeHeartbeatInterval = 6_500;
const passiveHeartbeatInterval = 15_000;
const pollingHeartbeatInterval = 4_000;
const activePollingHeartbeatInterval = 2_000;
const recoveryHeartbeatInterval = 2_000;
const reconnectMinDelay = 1_000;
const reconnectRotationDelay = 150;
const matureEventStreamAge = 20_000;
const currentLookupTimeout = 5_000;
const firstCurrentLookupRetry = 750;
const maxCurrentLookupRetry = 6_000;
const previousRestartThreshold = 3;
const maxPendingTrackPreviews = 3;
const startupOwnerCheckWindow = 6_000;
const ownerPresenceCooldown = 750;
const requestTimeout = 12_000;
const deadlineMargin = 750;
const queueLimit = 300;
const nextRepeat: Record<RepeatMode, RepeatMode> = { none: 'all', all: 'one', one: 'none' };

export type PlaybackConnection = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline' | 'unsupported';

interface PlaybackView {
  currentTrack: Track | null;
  queue: Track[];
  queueIndex: number;
  status: PlayerStatus;
  duration: number;
  shuffle: boolean;
  repeat: RepeatMode;
  mode: 'local' | 'active' | 'remote';
  connection: PlaybackConnection;
  devices: PlaybackDevice[];
  activeDeviceId: string | null;
  pendingDeviceId: string | null;
  outputConfirmation: 'checking' | 'unconfirmed' | null;
  coldStart: boolean;
  pendingPlayTrackId: number | null;
  needsGesture: boolean;
  notice: string | null;
}

export const initialPlaybackView: PlaybackView = {
  currentTrack: null, queue: [], queueIndex: -1, status: 'idle', duration: 0,
  shuffle: false, repeat: 'none', mode: 'remote', connection: 'connecting', devices: [],
  activeDeviceId: null, pendingDeviceId: null, outputConfirmation: null, coldStart: true, pendingPlayTrackId: null,
  needsGesture: false, notice: null,
};

function sameDevices(a: PlaybackDevice[], b: PlaybackDevice[]) {
  return a.length === b.length && a.every((device, index) => {
    const previous = b[index];
    return device.id === previous.id && device.name === previous.name &&
      device.platform === previous.platform && device.online === previous.online;
  });
}

function isNewer(snapshot: PlaybackSnapshot, previous: PlaybackSnapshot | null) {
  if (!previous) return true;
  if (snapshot.session.version !== previous.session.version) return snapshot.session.version > previous.session.version;
  const lease = snapshot.session.leaseUntil ?? 0;
  const previousLease = previous.session.leaseUntil ?? 0;
  if (lease !== previousLease) return lease > previousLease;
  const anchor = snapshot.session.positionAt ?? 0;
  const previousAnchor = previous.session.positionAt ?? 0;
  if (anchor !== previousAnchor) return anchor > previousAnchor;
  if (snapshot.serverTime !== previous.serverTime) return snapshot.serverTime > previous.serverTime;
  return !sameDevices(snapshot.devices, previous.devices);
}

function sameTimeline(a: PlaybackSnapshot['session'], b: PlaybackSnapshot['session']) {
  if (a.trackId !== b.trackId || a.activeDeviceId !== b.activeDeviceId) return false;
  if (a.timelineRevision !== undefined && b.timelineRevision !== undefined) {
    return a.timelineRevision === b.timelineRevision;
  }
  // Legacy servers have no independent marker for a same-track seek.
  return a.version === b.version || a.positionAt === b.positionAt;
}

function leaseRemaining(snapshot: PlaybackSnapshot) {
  return (snapshot.session.leaseUntil ?? 0) - snapshot.serverTime;
}

type Operation = (signal: AbortSignal) => Promise<PlaybackSnapshot>;
type LeaseConfirmation = boolean | ((snapshot: PlaybackSnapshot) => boolean);
type StoppedPlayback = {
  session: PlaybackSnapshot['session'];
  position?: number;
  wasLeased: boolean;
};
type CreateCommand = (snapshot: PlaybackSnapshot) => PlaybackCommand | null;
type SeekIntent = { id: string; trackId: number; position: number; local: boolean; epoch: number; restartFrom?: number };
type TransportIntent = { version: number; playing: boolean };
type TrackPreview = {
  track: Track;
  version: number;
  sentVersion?: number;
  previousPosition: number;
  queue?: number[];
  earlier: TrackPreview[];
  afterRestart?: string;
  ended?: boolean;
  transport?: TransportIntent;
};

export class PlaybackSession {
  private readonly api;
  private readonly abort = new AbortController();
  private requestLifetime = new AbortController();
  private readonly tracks = new Map<number, Track>();
  private readonly listeners = new Set<() => void>();
  readonly progress = createPlaybackProgress();
  private view = initialPlaybackView;
  private snapshot: PlaybackSnapshot | null = null;
  private serverOffset = -Infinity;
  private leaseDeadline = 0;
  private leaseEpoch: string | null | undefined;
  private leaseTimer = 0;
  private claimTimer = 0;
  private heartbeatTimer = 0;
  private progressTimer = 0;
  private reconnectTimer = 0;
  private seekTimer = 0;
  private engine: AudioEngine | null = null;
  private engineTrackId: number | null = null;
  private engineStatus: PlayerStatus = 'idle';
  private engineShouldPlay = false;
  private engineDuration = 0;
  private needsGesture = false;
  private registered = false;
  private registrationAttempted = false;
  private initialOwnerChecked = false;
  private establishedContext = false;
  private readonly earlierConnections = new Map<string, number>();
  private startupOutput: { deviceId: string; lastSeenAt: number; startedAt: number } | null = null;
  private earlyOwnerPresence: PlaybackSnapshot['ownerPresence'];
  private lastPresenceRefresh = -Infinity;
  private presenceTimer = 0;
  private refreshInFlight: Promise<void> | null = null;
  private refreshRequested = false;
  private ackInFlight = false;
  private handoffConfirmationInFlight = false;
  private ackPosition: number | undefined;
  private commands = Promise.resolve();
  private queuedCommands = 0;
  private readonly pendingPreviews = new Set<TrackPreview>();
  private trackPreview: TrackPreview | null = null;
  private startPosition: number | undefined;
  private eventsAbort: AbortController | null = null;
  private eventsHealthy = false;
  private reconnectDelay = reconnectMinDelay;
  private nextCatalogAttempt = 0;
  private catalogRequestPending = false;
  private currentLookup: { id: number; controller: AbortController; timeout: number } | null = null;
  private currentRetry: { id: number; delay: number; timer: number } | null = null;
  private readonly unavailableTracks = new Set<number>();
  private lastReportAt = -Infinity;
  private endedSession: PlaybackSnapshot['session'] | null = null;
  private deferredSeek: SeekIntent | null = null;
  private pendingSeek: SeekIntent | null = null;
  private seekInFlight: string | null = null;
  private seekEpoch = 0;
  private transport: TransportIntent | null = null;
  private sentTransport: { intent: TransportIntent; session: PlaybackSnapshot['session'] } | null = null;
  private pendingPlay: { trackId: number } | null = null;
  private prepared: { track: Track; audio: HTMLAudioElement; handoff: boolean } | null = null;
  private playbackTiming: { trackId: number; name: string; startedAt: number } | null = null;
  private suspended = false;
  private stoppedPlayback: StoppedPlayback | null = null;
  private pauseOnRestore: StoppedPlayback | null = null;
  private generation = 0;
  private connection: PlaybackConnection = 'connecting';
  private notice: string | null = null;

  constructor(
    readonly token: string,
    private readonly credentials: DeviceCredentials,
    private readonly deviceLabel: string,
    private readonly platform: DevicePlatform,
    private volume: number,
    private readonly onSessionExpired: (error: unknown, token: string) => void,
  ) {
    this.api = playbackApi(token, credentials);
  }

  get deviceId() { return this.credentials.deviceId; }
  private get running() { return !this.abort.signal.aborted && !this.suspended; }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getView = () => this.view;

  start() {
    const on = window.addEventListener.bind(window);
    on('pagehide', this.pageHidden);
    on('pageshow', this.wake);
    on('online', this.online);
    on('offline', this.offline);
    document.addEventListener('freeze', this.suspend);
    document.addEventListener('resume', this.wake);
    document.addEventListener('visibilitychange', this.checkLease);
    this.progressTimer = window.setInterval(this.tick, 250);
    void this.refresh();
    void this.connectEvents();
  }

  dispose(detach = true) {
    if (this.abort.signal.aborted) return;
    this.stopSession();
    if (detach) this.detach();
    this.abort.abort();
    clearInterval(this.progressTimer);
    window.removeEventListener('pagehide', this.pageHidden);
    window.removeEventListener('pageshow', this.wake);
    window.removeEventListener('online', this.online);
    window.removeEventListener('offline', this.offline);
    document.removeEventListener('freeze', this.suspend);
    document.removeEventListener('resume', this.wake);
    document.removeEventListener('visibilitychange', this.checkLease);
    this.listeners.clear();
  }

  setVolume(volume: number) {
    this.volume = volume;
    this.engine?.setVolume(volume);
  }

  rememberCatalog(tracks: readonly Track[]) {
    for (const track of tracks) this.tracks.set(track.id, track);
    this.resolveTracks();
    this.applyAudio();
    this.publish();
  }

  clearNotice = () => {
    this.notice = null;
    this.publish();
  };

  retryPlayback = () => {
    if (this.hasLease() && this.engineTrackId !== null) this.setPlaying(this.engineTrackId, true, true);
  };

  play = (track: Track, trackList?: Track[]) => {
    if (!this.running) return;
    const startingCold = !this.snapshot || this.needsFreshContext(this.snapshot);
    const resuming = this.pauseOnRestore?.session.trackId === track.id;
    if (this.engineTrackId === track.id && this.hasLease() && this.snapshot) {
      const playing = this.trackPreview ? this.engineShouldPlay
        : this.transportPlaying(this.snapshot) ?? (!resuming && this.isPlaying(this.snapshot));
      const retry = this.needsGesture || this.engineStatus === 'error' ||
        (playing && this.engineStatus === 'paused' && !this.transport && !this.endedSession);
      this.setPlaying(track.id, retry || !playing, retry);
      return;
    }
    for (const item of trackList ?? []) this.tracks.set(item.id, item);
    this.tracks.set(track.id, track);
    if (this.pendingPlay?.trackId === track.id) return;
    const pending = startingCold || !this.snapshot || this.snapshot.session.trackId !== track.id || !this.isPlaying(this.snapshot)
      ? { trackId: track.id } : null;
    const timing = pending ? this.beginPlaybackTiming(track.id, 'play-to-playing') : null;
    if (pending) {
      this.pendingPlay = pending;
      this.publish();
    }

    const selected = this.trackPreview?.track.id ?? (startingCold ? null : this.snapshot?.session.trackId);
    const explicitlySelecting = selected != null && selected !== track.id;
    const queueIds = [...new Set(trackList?.map(item => item.id) ?? this.trackPreview?.queue ??
      this.view.queue.map(item => item.id))];
    if (!queueIds.includes(track.id)) queueIds.push(track.id);
    const start = Math.max(0, Math.min(queueIds.indexOf(track.id), queueIds.length - queueLimit));
    const selectedQueue = queueIds.slice(start, start + queueLimit);
    const preview = explicitlySelecting ? this.previewTrack(track, undefined, selectedQueue) : null;
    const session = this.snapshot?.session;
    if (pending && !this.engine && !session?.pendingDeviceId &&
        (!session?.activeDeviceId || session.activeDeviceId === this.deviceId ||
          (session.leaseUntil ?? 0) <= this.serverNow)) this.prepareAudio(track);
    this.send((snapshot) => {
      if (startingCold && this.needsFreshContext(snapshot)) {
        return { type: 'play', trackId: track.id, queue: selectedQueue, freshStart: true };
      }
      if (snapshot.session.trackId === track.id) {
        if (resuming) {
          this.pauseOnRestore = null;
          return { type: 'play' };
        }
        if (this.needsOwnerConfirmation(snapshot)) return { type: 'play' };
        if ((explicitlySelecting || startingCold) && this.isPlaying(snapshot)) return null;
        return this.isPlaying(snapshot) ? { type: 'pause' } : { type: 'play' };
      }
      return { type: 'play', trackId: track.id, queue: selectedQueue };
    }, (failed) => {
      if (this.pendingPlay === pending) {
        this.pendingPlay = null;
        if (pending && this.prepared?.track.id === track.id) this.clearPreparedAudio();
      }
      if (failed || !this.hasLease() || this.engineTrackId !== track.id) this.cancelPlaybackTiming(timing);
      this.finishPreview(preview, failed);
    }, false, preview);
  };

  playNext = () => {
    if (!this.snapshot || this.needsFreshContext(this.snapshot)) return;
    const session = this.snapshot.session;
    const latest = this.trackPreview;
    const queue = latest ? latest.queue : session?.queue;
    // Before the server confirms the preview, only predict Next from an
    // unshuffled queue we actually sent. Never infer a new shuffle order.
    const index = latest && queue ? queue.indexOf(latest.track.id) : -1;
    const nextId = !latest ? session?.nextTrackId
      : session?.shuffle === false && queue && index >= 0 ? queue[(index + 1) % queue.length] : undefined;
    const track = nextId == null ? undefined : this.tracks.get(nextId);
    const timing = track ? this.beginPlaybackTiming(track.id, 'next-to-playing') : null;
    const preview = track ? this.previewTrack(track, undefined, queue) : null;
    this.send(() => ({ type: 'next' }), (failed) => {
      if (failed || this.engineTrackId !== nextId) this.cancelPlaybackTiming(timing);
      this.finishPreview(preview, failed);
    }, false, preview);
  };

  private previewTrack(track: Track, restart?: SeekIntent, queue?: number[]): TrackPreview | null {
    const session = this.snapshot?.session;
    const prior = this.trackPreview;
    const followsRestart = restart?.local && this.queuedCommands === 1 && this.pendingSeek === restart;
    const followsTrackCommands = this.queuedCommands > 0 && this.pendingPreviews.size === this.queuedCommands &&
      this.queuedCommands < maxPendingTrackPreviews && !this.pendingSeek && !prior?.afterRestart;
    const engineTrackId = prior?.track.id ?? session?.trackId;
    if (!session || session.anchorPosition === undefined || engineTrackId === track.id ||
      !this.engine || this.engineTrackId !== engineTrackId || !this.hasLease() || this.needsGesture ||
      (!followsRestart && !followsTrackCommands && (this.queuedCommands || this.pendingSeek || prior))) return null;
    const preview: TrackPreview = {
      track, version: session.version, previousPosition: this.engine.currentTime, queue,
      earlier: prior ? [...prior.earlier, prior] : [],
      ...(followsRestart && { afterRestart: restart.id }),
    };
    this.trackPreview = preview;
    this.engineTrackId = track.id;
    this.engineShouldPlay = true;
    const prepared = this.takePreparedAudio(track);
    if (this.prepared && !this.prepared.handoff) this.clearPreparedAudio();
    this.engine.load(track, { prepared });
    this.publish();
    return preview;
  }

  private finishPreview(preview: TrackPreview | null, failed = false) {
    const latest = this.trackPreview;
    if (!preview || !latest || (latest !== preview && (!failed || !latest.earlier.includes(preview)))) return;
    this.startPosition = this.rollbackPosition(latest);
    this.trackPreview = null;
    this.applyAudio(true);
  }

  private rollbackPosition(preview: TrackPreview) {
    return (preview.earlier[0] ?? preview).previousPosition;
  }

  private prepareAudio(track: Track, handoffPosition?: number) {
    if (this.prepared?.track.id === track.id && this.prepared.track.streamUrl === track.streamUrl) {
      if (handoffPosition !== undefined) this.prepared.handoff = true;
      return;
    }
    this.clearPreparedAudio();
    this.prepared = { track, audio: preloadAudio(track.streamUrl, handoffPosition), handoff: handoffPosition !== undefined };
  }

  private clearPreparedAudio() {
    if (!this.prepared) return;
    unloadAudio(this.prepared.audio);
    this.prepared = null;
  }

  private takePreparedAudio(track: Track) {
    const prepared = this.prepared;
    if (prepared?.track.id !== track.id) return;
    if (prepared.track.streamUrl !== track.streamUrl || prepared.audio.error) {
      this.clearPreparedAudio();
      return;
    }
    this.prepared = null;
    return prepared.audio;
  }

  private prepareUpcomingTrack() {
    const nextId = this.snapshot?.session.endedTrackId;
    if (!this.engine || this.trackPreview || this.pendingPlay) return;
    if (this.prepared && this.prepared.track.id !== nextId) this.clearPreparedAudio();
    if (nextId == null || nextId === this.engineTrackId || !this.engine.canPreloadNext) return;
    const next = this.tracks.get(nextId);
    if (next) this.prepareAudio(next);
  }

  private beginPlaybackTiming(trackId: number, name: string) {
    return this.playbackTiming = { trackId, name, startedAt: performance.now() };
  }

  private cancelPlaybackTiming(timing: PlaybackSession['playbackTiming']) {
    if (this.playbackTiming === timing) this.playbackTiming = null;
  }
  playPrev = () => {
    if (!this.running || this.needsFreshContext(this.snapshot)) return;
    const session = this.snapshot?.session;
    if (!session || session.trackId === null || session.previousTrackId === undefined) {
      this.send(() => ({ type: 'previous' }));
      return;
    }
    const trackId = this.trackPreview?.track.id ?? session.trackId;
    const pending = this.pendingSeek?.trackId === trackId ? this.pendingSeek : null;
    const local = this.engineTrackId === trackId && this.hasLease() ? this.engine?.currentTime : undefined;
    const position = pending?.position ?? local ?? this.position();
    if (position > previousRestartThreshold) {
      // Apply the restart on tap, not when the server finally receives Previous.
      this.queueSeek(0, position);
      this.flushSeek();
      return;
    }
    const track = session.previousTrackId === null ? undefined : this.tracks.get(session.previousTrackId);
    const restart = pending?.restartFrom !== undefined ? pending : undefined;
    const preview = !this.trackPreview && track ? this.previewTrack(track, restart, session.queue) : null;
    this.send(() => ({ type: 'previous', skipRestart: true }), (failed) => this.finishPreview(preview, failed), false, preview);
  };
  toggleShuffle = () => this.send(({ session }) => ({ type: 'setShuffle', shuffle: !session.shuffle }));
  cycleRepeat = () => this.send(({ session }) => ({ type: 'setRepeat', repeat: nextRepeat[session.repeat] }));
  takeOver = (targetDeviceId = this.deviceId) => {
    if (!this.snapshot || this.needsFreshContext(this.snapshot)) return;
    this.send(() => ({ type: 'transfer', targetDeviceId }));
  };

  seek = (ratio: number) => {
    if (Number.isFinite(ratio)) this.queueSeek(this.view.duration * Math.min(1, Math.max(0, ratio)));
  };

  private queueSeek(position: number, restartFrom?: number) {
    const session = this.snapshot?.session;
    const trackId = this.trackPreview?.track.id ?? session?.trackId;
    if (trackId == null || (!this.view.duration && position !== 0) || !Number.isFinite(position)) return;
    const seek: SeekIntent = {
      trackId, id: newPlaybackId(), position: Math.max(0, Math.min(this.view.duration, position)),
      local: session?.timelineRevision !== undefined && this.hasLease() && this.engineTrackId === trackId,
      epoch: this.seekEpoch, restartFrom,
    };
    this.pendingSeek = this.deferredSeek = seek;
    if (seek.local) this.engine?.seekTo(seek.position);
    this.publishProgress();
    clearTimeout(this.seekTimer);
    this.seekTimer = window.setTimeout(this.flushSeek, 120);
  }

  private flushSeek = () => {
    const seek = this.deferredSeek;
    if (!seek) return;
    clearTimeout(this.seekTimer);
    this.deferredSeek = null;
    this.enqueue(({ session }) => {
      if (seek.epoch !== this.seekEpoch || session.trackId !== seek.trackId || session.pendingDeviceId ||
        (seek.local && !this.hasLease())) return null;
      this.seekInFlight = seek.id;
      return { type: 'seek', position: seek.position, seekId: seek.id };
    }, (failed) => {
      if (this.seekInFlight === seek.id) this.seekInFlight = null;
      if (this.pendingSeek !== seek) return;
      this.pendingSeek = null;
      if (failed && seek.local) {
        if (this.trackPreview?.afterRestart === seek.id && seek.restartFrom !== undefined) {
          this.trackPreview.afterRestart = undefined;
          this.trackPreview.previousPosition = seek.restartFrom;
        }
        this.applyAudio(true);
        this.refreshSoon();
      }
      this.publishProgress();
    }, true);
  };

  private cancelSeeks() {
    this.seekEpoch++;
    this.pendingSeek = this.deferredSeek = null;
    clearTimeout(this.seekTimer);
  }

  private transportPlaying(snapshot: PlaybackSnapshot) {
    return this.transport?.version === snapshot.session.version ? this.transport.playing : undefined;
  }

  private setPlaying(trackId: number, playing: boolean, retry = false) {
    const base = this.snapshot?.session;
    const preview = this.trackPreview?.track.id === trackId ? this.trackPreview : null;
    const local = base && (base.trackId === trackId || preview) && this.hasLease() && this.engineTrackId === trackId;
    const position = local && this.engineDuration ? this.engine?.currentTime : undefined;
    const intent = local ? { version: base.version, playing } : null;
    if (intent) {
      if (playing) {
        this.pauseOnRestore = null;
        this.needsGesture = false;
        this.endedSession = null;
      }
      if (preview) {
        preview.transport = intent;
        this.engineShouldPlay = playing;
        if (playing) this.engine?.resume();
        else this.engine?.pause();
      } else {
        this.transport = intent;
        this.applyAudio(false, retry);
      }
      this.publish();
    }
    this.send((snapshot) => {
      if (snapshot.session.trackId !== trackId || (local && !this.hasLease())) return null;
      if (playing === this.isPlaying(snapshot)) return null;
      if (intent) this.sentTransport = { intent, session: snapshot.session };
      if (playing) return { type: 'play' };
      const sameTrack = base && sameTimeline(base, snapshot.session);
      return { type: 'pause', position: sameTrack || (intent && this.transport === intent) ? position : undefined };
    }, (failed) => {
      if (this.sentTransport?.intent === intent) this.sentTransport = null;
      if (intent && this.transport === intent) {
        this.transport = null;
        this.applyAudio();
      }
      if (failed) this.refreshSoon();
    });
  }

  private get serverNow() {
    return this.serverOffset + performance.now();
  }

  private isPlaying({ session }: PlaybackSnapshot) {
    return session.playing && !session.pendingDeviceId &&
      (this.hasLease() || (session.leaseUntil ?? 0) > this.serverNow);
  }

  private hasLease() {
    const session = this.snapshot?.session;
    return this.running && session?.activeDeviceId === this.deviceId && !session.pendingDeviceId &&
      session.ownerEpoch !== null && session.ownerEpoch === this.leaseEpoch && performance.now() < this.leaseDeadline;
  }

  private clearLease() {
    this.leaseDeadline = 0;
    this.leaseEpoch = undefined;
    clearTimeout(this.leaseTimer);
  }

  private position() {
    const snapshot = this.snapshot;
    if (!snapshot) return 0;
    const { session } = snapshot;
    const limit = Math.min(this.serverNow, session.leaseUntil ?? snapshot.serverTime);
    const elapsed = session.playing && !session.pendingDeviceId ? Math.max(0, limit - snapshot.serverTime) / 1_000 : 0;
    return Math.max(0, session.position + elapsed);
  }

  private checkLease = () => {
    if (this.engine && !this.hasLease()) this.stopAudio();
    if (!document.hidden && this.running) void this.refresh();
    this.publish();
  };

  private tick = () => {
    if (!this.running) return;
    if (this.engine && !this.hasLease()) {
      this.stopAudio();
      this.publish();
    } else if (!this.engine && this.snapshot) {
      if ((this.view.activeDeviceId && (this.snapshot.session.leaseUntil ?? 0) <= this.serverNow) ||
          (this.view.outputConfirmation && !this.needsOwnerConfirmation(this.snapshot)) ||
          (this.view.outputConfirmation === 'checking' && this.ownerCheckTimedOut())) this.publish();
      else this.publishProgress();
    } else if (this.engine) {
      this.prepareUpcomingTrack();
    }
  };

  private online = () => {
    if (!this.running) return;
    this.refreshSoon();
    void this.connectEvents();
  };

  private offline = () => {
    if (!this.running) return;
    this.connection = this.snapshot ? 'reconnecting' : 'offline';
    this.eventsAbort?.abort();
    this.scheduleHeartbeat();
    this.publish();
  };

  private pageHidden = (event: PageTransitionEvent) => {
    if (event.persisted) this.suspend();
    else this.dispose();
  };

  private suspend = () => this.stopSession();

  private stopSession() {
    if (this.suspended) return;
    const wasLeased = this.hasLease();
    const session = this.snapshot?.session;
    const trackPosition = wasLeased && this.engineTrackId === session?.trackId && this.engineDuration &&
        !this.pendingSeek?.local && !this.trackPreview ? this.engine?.currentTime : undefined;
    const position = session?.activeDeviceId === this.deviceId ? trackPosition ?? this.ackPosition : undefined;
    this.stoppedPlayback = session ? { session, position, wasLeased } : null;
    // Stop the actual audio *before* telling the server this permit can be released.
    this.stopAudio();
    this.suspended = true;
    this.generation++;
    this.requestLifetime.abort();
    this.cancelCurrentLookup();
    this.clearCurrentRetry();
    this.clearLease();
    this.cancelSeeks();
    this.seekInFlight = null;
    this.transport = null;
    this.pendingPlay = null;
    this.clearPreparedAudio();
    this.playbackTiming = null;
    this.startPosition = undefined;
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.claimTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.presenceTimer);
    this.presenceTimer = 0;
    this.eventsAbort?.abort();
  }

  private detach() {
    if (!this.registrationAttempted) return;
    const stopped = this.stoppedPlayback;
    const session = stopped?.session;
    if (!session || session.ownerEpoch !== undefined) {
      // Registration may still be in flight. A detach that wins the race
      // fences this page's connection id before the late registration arrives.
      const ownerEpoch = session?.activeDeviceId === this.deviceId ? session.ownerEpoch : undefined;
      void this.api.detach(session?.version, stopped?.position, ownerEpoch).catch(() => {});
    } else if (stopped?.wasLeased) {
      // The old API has no detach endpoint; its existing release is safe.
      void this.api.command(session.version, { type: 'release', position: stopped.position }, { keepalive: true }).catch(() => {});
    }
  }

  private wake = () => {
    if (!this.suspended || this.abort.signal.aborted || this.connection === 'unsupported') return;
    const stopped = this.stoppedPlayback;
    this.stoppedPlayback = null;
    this.suspended = false;
    this.requestLifetime = new AbortController();
    if (stopped?.wasLeased && stopped.session.playing) {
      // BFCache/freeze is not a disconnect. Reuse this page's connection, but
      // don't silently restart audio that actually stopped during suspension.
      this.pauseOnRestore = stopped;
      this.send((snapshot) => this.pauseOnRestore === stopped && snapshot.session.activeDeviceId === this.deviceId &&
        snapshot.session.ownerEpoch === stopped.session.ownerEpoch && sameTimeline(stopped.session, snapshot.session) &&
        this.isPlaying(snapshot) ? { type: 'pause', position: stopped.position } : null, (failed) => {
        if (!failed && this.pauseOnRestore === stopped) {
          this.pauseOnRestore = null;
          this.applyAudio();
        }
      }, true);
    }
    this.refreshSoon();
    void this.connectEvents();
  };

  private refresh(): Promise<void> {
    if (!this.running) return Promise.resolve();
    if (this.refreshInFlight) return this.refreshInFlight;
    clearTimeout(this.heartbeatTimer);
    this.refreshInFlight = (async () => {
      let registrationError: unknown;
      if (!this.registered) {
        this.registrationAttempted = true;
        registrationError = await this.request((signal) => this.api.register(this.deviceLabel, this.platform, signal), false, (received) => {
          this.registered = true;
          this.checkStartupOwner(received);
        });
        // A new controller already has a snapshot. Only the current output
        // needs an immediate heartbeat to confirm its existing lease.
        if (this.registered && this.snapshot && this.snapshot.session.activeDeviceId !== this.deviceId) {
          this.publish();
          return;
        }
      }
      if (this.registered) {
        const report = this.getReport();
        const previous = this.snapshot?.session;
        const ownerEpoch = previous?.activeDeviceId === this.deviceId ? previous.ownerEpoch : undefined;
        const isReceiving = previous?.pendingDeviceId === this.deviceId;
        const observedDeviceIds = this.snapshot?.confirmsOwnerPresence && ownerEpoch && this.hasLease()
          ? this.snapshot.devices.filter(device => device.online && device.id !== this.deviceId).map(device => device.id) : undefined;
        const error = await this.request((signal) => this.api.heartbeat(signal, { report, ownerEpoch, observedDeviceIds }),
          (received) => isReceiving || received.session.ownerEpoch === ownerEpoch, () => {
          if (report) this.lastReportAt = performance.now();
        });
        if (error instanceof PlaybackApiError && (error.status === 403 || error.status === 404)) {
          this.registered = false;
        }
      } else if (!this.snapshot) {
        const sessionError = await this.request((signal) => this.api.session(signal), false);
        // A legacy server has neither route. A live shared session or a transient error
        // must still use the lease rather than starting a second local audio engine.
        if (this.running && !this.snapshot &&
            registrationError instanceof PlaybackApiError && registrationError.status === 404 &&
            sessionError instanceof PlaybackApiError && sessionError.status === 404) {
          this.suspend();
          clearInterval(this.progressTimer);
          this.connection = 'unsupported';
          this.notice = null;
          this.publish();
        }
      }
    })().finally(() => {
      this.refreshInFlight = null;
      if (this.refreshRequested) {
        this.refreshRequested = false;
        void this.refresh();
      } else this.scheduleHeartbeat();
    });
    return this.refreshInFlight;
  }

  private scheduleHeartbeat() {
    clearTimeout(this.heartbeatTimer);
    if (!this.running) return;
    let delay = passiveHeartbeatInterval;
    if (this.connection === 'reconnecting' || this.connection === 'offline') {
      delay = recoveryHeartbeatInterval;
    } else if (!this.eventsHealthy) {
      delay = this.snapshot?.session.activeDeviceId === this.deviceId
        ? activePollingHeartbeatInterval : pollingHeartbeatInterval;
    } else if (this.snapshot?.session.activeDeviceId === this.deviceId) {
      delay = activeHeartbeatInterval;
    }
    this.heartbeatTimer = window.setTimeout(() => void this.refresh(), delay);
  }

  private getReport() {
    const session = this.snapshot?.session;
    if (!session || session.trackId === null || !this.hasLease() || !this.engine ||
      this.engineTrackId !== session.trackId || this.engineStatus !== 'playing' ||
      this.pendingSeek || this.seekInFlight || this.transport || !session.playing ||
      performance.now() - this.lastReportAt < 12_000) return undefined;
    // Timestamp the media clock sample, not the later HTTP arrival. The
    // server offset comes from received snapshots, never the device wall clock.
    return {
      trackId: session.trackId, version: session.version, position: this.engine.currentTime,
      sampledAtServerTime: Math.floor(this.serverNow),
    };
  }

  private refreshSoon() {
    if (this.refreshInFlight) this.refreshRequested = true;
    else void this.refresh();
  }

  private async request(operation: Operation, confirmsLease: LeaseConfirmation, onSuccess?: (snapshot: PlaybackSnapshot) => void) {
    if (!this.running) return;
    const controller = new AbortController();
    const lifetime = this.requestLifetime.signal;
    const cancel = () => controller.abort();
    const timeout = window.setTimeout(cancel, requestTimeout);
    lifetime.addEventListener('abort', cancel, { once: true });
    const startedAt = performance.now();
    const generation = this.generation;
    try {
      const snapshot = await operation(controller.signal);
      if (!this.running || generation !== this.generation) return;
      onSuccess?.(snapshot);
      const confirmation = typeof confirmsLease === 'function' ? confirmsLease(snapshot) : confirmsLease;
      this.acceptSnapshot(snapshot, confirmation ? startedAt : undefined);
    } catch (error) {
      if (!this.running || generation !== this.generation) return;
      this.handleError(error);
      return error;
    } finally {
      clearTimeout(timeout);
      lifetime.removeEventListener('abort', cancel);
    }
  }

  private handleError(error: unknown) {
    if (error instanceof PlaybackApiError && error.status === 401) {
      this.dispose(false);
      this.onSessionExpired(error, this.token);
      return;
    }
    if (error instanceof PlaybackApiError && error.snapshot) {
      this.acceptSnapshot(error.snapshot);
      return;
    }
    if (error instanceof PlaybackApiError && error.status < 500 && error.status !== 429) return;
    this.connection = this.snapshot ? 'reconnecting' : 'offline';
    this.publish();
  }

  private async connectEvents() {
    if (!this.running || this.eventsAbort) return;
    clearTimeout(this.reconnectTimer);
    const controller = new AbortController();
    this.eventsAbort = controller;
    const connectedAt = performance.now();
    let cleanEnd = false;
    let idleTimer = 0;
    const activity = () => {
      clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => controller.abort(), 35_000);
    };
    activity();
    try {
      await this.api.events(controller.signal, (snapshot) => {
        if (!this.running || controller.signal.aborted) return;
        this.eventsHealthy = true;
        this.acceptSnapshot(snapshot);
      }, activity);
      cleanEnd = !controller.signal.aborted;
    } catch (error) {
      // Heartbeats deliver snapshots while the event stream is unavailable.
      if (this.running && error instanceof PlaybackApiError && error.status === 401) this.handleError(error);
    } finally {
      clearTimeout(idleTimer);
      const wasHealthy = this.eventsHealthy;
      const mature = wasHealthy && performance.now() - connectedAt >= matureEventStreamAge;
      const plannedRotation = mature && cleanEnd;
      this.eventsHealthy = false;
      this.eventsAbort = null;
      if (this.running) {
        // The server intentionally rotates a healthy stream. Don't leave a
        // full backoff gap, but keep backoff on failed or short-lived streams.
        const delay = plannedRotation ? reconnectRotationDelay : mature ? reconnectMinDelay : this.reconnectDelay;
        this.reconnectDelay = plannedRotation ? reconnectMinDelay : Math.min(15_000, delay * 2);
        this.reconnectTimer = window.setTimeout(() => void this.connectEvents(), delay);
        if (wasHealthy) {
          if (!plannedRotation && this.hasLease()) this.refreshSoon();
          else this.scheduleHeartbeat();
        }
      }
    }
  }

  private send(createCommand: CreateCommand, onSettled?: (failed: boolean) => void, retryConflict = false, preview?: TrackPreview | null) {
    this.flushSeek();
    this.enqueue(createCommand, onSettled, retryConflict, preview);
  }

  private enqueue(createCommand: CreateCommand, onSettled?: (failed: boolean) => void, retryConflict = false, preview?: TrackPreview | null) {
    const generation = this.generation;
    const queuedAt = performance.now();
    this.queuedCommands++;
    if (preview) this.pendingPreviews.add(preview);
    this.commands = this.commands.catch(() => {}).then(async () => {
      const dequeuedAt = performance.now();
      if (!this.running || generation !== this.generation) return;
      if (!this.registered || !this.snapshot) await this.refresh();
      if (!this.running || generation !== this.generation) return;
      if (!this.registered || !this.snapshot) {
        this.notice = 'Не удалось связаться с плеером. Попробуйте ещё раз.';
        onSettled?.(true);
        this.publish();
        return;
      }
      const base = this.snapshot;
      const execute = async (snapshot: PlaybackSnapshot) => {
        const command = createCommand(snapshot);
        if (!command) return;
        const startedAt = performance.now();
        if (snapshot === base) {
          recordPlaybackTiming(`command-queue-${command.type}`, queuedAt, dequeuedAt);
          recordPlaybackTiming(`command-ready-${command.type}`, dequeuedAt, startedAt);
        }
        const session = snapshot.session;
        if (preview) preview.sentVersion = session.version;
        const ownerEpoch = session.activeDeviceId === this.deviceId ? session.ownerEpoch : undefined;
        const claims = command.type === 'play' && (session.activeDeviceId !== this.deviceId ||
          (session.leaseUntil ?? 0) <= this.serverNow) || command.type === 'transfer' && command.targetDeviceId === this.deviceId;
        const error = await this.request((signal) => this.api.command(session.version, command, { signal, ownerEpoch }),
          (received) => claims || received.session.ownerEpoch === ownerEpoch);
        recordPlaybackTiming(`command-${command.type}`, startedAt);
        if (command.type === 'seek' && command.seekId && this.snapshot?.session.timelineRevision === command.seekId) return;
        return error;
      };
      let error = await execute(base);
      const current = this.snapshot;
      if (retryConflict && error instanceof PlaybackApiError && error.status === 409 &&
        this.running && generation === this.generation && current && current.session.version > base.session.version &&
        sameTimeline(base.session, current.session) && current.session.pendingDeviceId === base.session.pendingDeviceId) {
        error = await execute(current);
      }
      if (!this.running || generation !== this.generation) return;
      this.notice = error ? 'Не удалось применить действие. Попробуйте ещё раз.' : null;
      onSettled?.(Boolean(error));
      this.publish();
    }).finally(() => {
      this.queuedCommands--;
      if (preview) this.pendingPreviews.delete(preview);
    });
  }

  private acceptSnapshot(snapshot: PlaybackSnapshot, startedAt?: number) {
    if (!Number.isSafeInteger(snapshot?.session?.version) || !Number.isFinite(snapshot?.serverTime) ||
      !Array.isArray(snapshot.session.queue) || !Array.isArray(snapshot.devices)) return;
    const previous = this.snapshot;
    const wasLeased = this.hasLease();
    const fresh = isNewer(snapshot, previous);
    if (fresh) {
      this.snapshot = snapshot;
      // Each receive gives a lower bound on server time. A slower response
      // cannot set the clock back or reset the age of a delayed snapshot.
      this.serverOffset = Math.max(this.serverOffset, snapshot.serverTime - performance.now());
    }
    const current = this.snapshot!;
    if (this.registered) this.observePreviousOwner(current);
    else if (snapshot.ownerPresence) this.earlyOwnerPresence = snapshot.ownerPresence;
    const presenceVerified = this.acceptOwnerPresence(snapshot.ownerPresence);
    if (!fresh && startedAt === undefined && !presenceVerified) return;
    const { session } = current;
    const own = session.activeDeviceId === this.deviceId;
    const live = (session.leaseUntil ?? 0) > current.serverTime;
    const handoff = own && session.pendingDeviceId && live;
    const stillActive = own && !session.pendingDeviceId && live;
    const epochChanged = previous !== null && previous.session.ownerEpoch !== session.ownerEpoch;
    if (this.pauseOnRestore && (!stillActive || !session.playing || epochChanged ||
        !sameTimeline(this.pauseOnRestore.session, session))) this.pauseOnRestore = null;
    this.connection = 'online';
    if (this.transport && (this.transport.version !== session.version || epochChanged)) {
      const sent = this.sentTransport;
      // A serialized Pause can reach us through SSE while the user's subsequent
      // Play is already audible and still waiting for that Pause's HTTP result.
      if (stillActive && !epochChanged && sent && sent.intent !== this.transport &&
        session.version === sent.session.version + 1 && sameTimeline(sent.session, session) &&
        session.playing === sent.intent.playing) {
        this.transport.version = session.version;
      } else {
        this.transport = null;
      }
    }
    const moved = previous !== null && !sameTimeline(previous.session, session);
    const preview = this.trackPreview;
    // A rapid second Previous can already be audible on the current lease.
    // The first tap's confirmed restart updates the base, not the audio.
    if (preview?.afterRestart && session.timelineRevision === preview.afterRestart && stillActive && !epochChanged &&
        session.trackId === previous?.session.trackId) {
      preview.version = session.version;
      preview.afterRestart = undefined;
    }
    const acknowledges = (candidate: TrackPreview) => stillActive && !epochChanged &&
      candidate.sentVersion === session.version - 1 && session.trackId === candidate.track.id && session.anchorPosition === 0;
    const confirmedPreview = Boolean(preview && acknowledges(preview));
    const earlierIndex = preview?.earlier.findIndex(acknowledges) ?? -1;
    if (preview && earlierIndex >= 0) {
      // The response for B is authoritative, but C is already loading or
      // audible on this same lease. Rebase C without changing the source.
      preview.earlier = preview.earlier.slice(earlierIndex + 1);
      preview.version = session.version;
    }
    const discardPreview = Boolean(preview && (session.version !== preview.version || !stillActive || epochChanged));
    if (moved) this.startPosition = session.anchorPosition;
    if (preview && discardPreview) {
      this.trackPreview = null;
      if (!moved && stillActive) this.startPosition = this.rollbackPosition(preview);
      if (confirmedPreview) {
        this.startPosition = undefined;
        if (preview.transport) {
          preview.transport.version = session.version;
          this.transport = preview.transport;
        }
      }
    }
    const ownSeek = moved && this.seekInFlight !== null && session.timelineRevision === this.seekInFlight;
    const unconfirmedSeek = this.pendingSeek?.local && session.timelineRevision !== this.pendingSeek.id;
    if (moved && this.endedSession) {
      this.endedSession = ownSeek && sameTimeline(this.endedSession, previous.session) ? session : null;
    }
    if (confirmedPreview && preview?.ended) this.endedSession = session;
    if ((moved && !ownSeek && !confirmedPreview && earlierIndex < 0) || session.pendingDeviceId ||
        (wasLeased && (!stillActive || epochChanged))) {
      this.cancelSeeks();
    }

    if (handoff) {
      const position = this.stopAudio(session.trackId) ?? (!moved && preview ? this.rollbackPosition(preview) : undefined);
      if ((moved && !ownSeek) || unconfirmedSeek) this.ackPosition = undefined;
      else this.ackPosition = position ?? this.ackPosition;
      this.clearLease();
      this.acknowledge(current);
    } else if (!stillActive) {
      this.stopAudio();
      this.clearLease();
      this.ackPosition = undefined;
    } else {
      if (this.leaseEpoch !== session.ownerEpoch) this.clearLease();
      const confirmed = startedAt !== undefined && snapshot.session.version === session.version &&
        snapshot.session.ownerEpoch === session.ownerEpoch && session.ownerEpoch !== null &&
        snapshot.session.activeDeviceId === this.deviceId && !snapshot.session.pendingDeviceId;
      if (confirmed) {
        const deadline = startedAt + leaseRemaining(snapshot) - deadlineMargin;
        this.leaseEpoch = session.ownerEpoch;
        this.leaseDeadline = Math.max(this.leaseDeadline, deadline);
        clearTimeout(this.leaseTimer);
        this.leaseTimer = window.setTimeout(this.checkLease, Math.max(0, this.leaseDeadline - performance.now()));
        if (!this.refreshInFlight) this.scheduleHeartbeat();
      } else if (epochChanged || previous?.session.activeDeviceId !== this.deviceId || previous.session.pendingDeviceId) {
        this.refreshSoon();
      }
      this.ackPosition = undefined;
    }

    clearTimeout(this.claimTimer);
    if (session.pendingDeviceId === this.deviceId) {
      if (previous?.session.pendingDeviceId !== this.deviceId) this.confirmHandoff();
      const wait = Math.max(0, (session.leaseUntil ?? 0) - this.serverNow);
      // Retry promptly after an unresponsive previous device's lease expires.
      this.claimTimer = window.setTimeout(() => this.refreshSoon(), Math.max(250, wait + 100));
    }

    if (this.hasLease()) this.establishedContext = true;
    if ((fresh || !wasLeased) && this.hasLease() && current.confirmsOwnerPresence &&
        current.devices.some(device => device.online && device.id !== this.deviceId &&
          (!wasLeased || !previous?.devices.some(old => old.online && old.id === device.id)))) {
      this.announceOwnerPresence();
    }
    if (previous && stillActive && !confirmedPreview && session.trackId !== null &&
        previous.session.trackId !== session.trackId && this.playbackTiming?.trackId !== session.trackId) {
      this.beginPlaybackTiming(session.trackId, 'snapshot-to-playing');
    }
    this.resolveTracks();
    this.applyAudio((moved && !ownSeek && !confirmedPreview) || (discardPreview && !confirmedPreview));
    this.publish();
  }

  private announceOwnerPresence() {
    if (this.presenceTimer) return;
    const ping = () => {
      this.presenceTimer = 0;
      if (!this.hasLease()) return;
      this.lastPresenceRefresh = performance.now();
      this.refreshSoon();
    };
    const delay = ownerPresenceCooldown - (performance.now() - this.lastPresenceRefresh);
    // Coalesce a burst of joins without dropping a join during the cooldown.
    if (delay > 0) this.presenceTimer = window.setTimeout(ping, delay);
    else ping();
  }

  private needsFreshContext(snapshot: PlaybackSnapshot | null) {
    return Boolean(snapshot?.confirmsOwnerPresence && !this.establishedContext);
  }

  private checkStartupOwner(snapshot: PlaybackSnapshot) {
    if (this.initialOwnerChecked) return;
    this.initialOwnerChecked = true;
    // At cold start, rows left over from an older session aren't live
    // endpoints until they report new activity after this connection joined.
    if (snapshot.confirmsOwnerPresence && snapshot.session.trackId !== null) {
      for (const device of snapshot.devices) this.earlierConnections.set(device.id, device.lastSeenAt);
    }
    this.observePreviousOwner(snapshot);
    this.acceptOwnerPresence(snapshot.ownerPresence ?? this.earlyOwnerPresence);
    this.earlyOwnerPresence = undefined;
  }

  private observePreviousOwner(snapshot: PlaybackSnapshot) {
    const { activeDeviceId, pendingDeviceId } = snapshot.session;
    if (!this.needsFreshContext(snapshot) || !activeDeviceId || activeDeviceId === this.deviceId ||
        pendingDeviceId || leaseRemaining(snapshot) <= 0 || this.startupOutput?.deviceId === activeDeviceId) return;
    this.startupOutput = {
      deviceId: activeDeviceId,
      lastSeenAt: snapshot.devices.find(device => device.id === activeDeviceId)?.lastSeenAt ?? 0,
      startedAt: performance.now(),
    };
  }

  private acceptOwnerPresence(presence: PlaybackSnapshot['ownerPresence']) {
    const session = this.snapshot?.session;
    if (!presence || !this.startupOutput || this.startupOutput.deviceId !== presence.deviceId ||
        session?.activeDeviceId !== presence.deviceId || session.pendingDeviceId ||
        session.ownerEpoch !== presence.ownerEpoch || (session.leaseUntil ?? 0) <= this.serverNow ||
        !Array.isArray(presence.observedDeviceIds) || !presence.observedDeviceIds.includes(this.deviceId)) return false;
    this.startupOutput = null;
    this.establishedContext = true;
    return true;
  }

  private needsOwnerConfirmation(snapshot: PlaybackSnapshot | null) {
    const id = snapshot?.session.activeDeviceId;
    return Boolean(snapshot?.confirmsOwnerPresence && id && id !== this.deviceId && !snapshot.session.pendingDeviceId &&
      (snapshot.session.leaseUntil ?? 0) > this.serverNow && this.needsFreshContext(snapshot));
  }

  private ownerCheckTimedOut() {
    return this.startupOutput !== null && performance.now() - this.startupOutput.startedAt >= startupOwnerCheckWindow;
  }

  private acknowledge({ session }: PlaybackSnapshot) {
    if (this.ackInFlight) return;
    this.ackInFlight = true;
    void this.request((signal) => this.api.acknowledge(session.version, this.ackPosition, signal, session.ownerEpoch), false)
      .finally(() => { this.ackInFlight = false; });
  }

  private confirmHandoff() {
    if (!this.registered || this.handoffConfirmationInFlight) return;
    this.handoffConfirmationInFlight = true;
    void this.request((signal) => this.api.heartbeat(signal, { waitForHandoff: true }), true)
      .finally(() => { this.handoffConfirmationInFlight = false; });
  }

  private cancelCurrentLookup() {
    const lookup = this.currentLookup;
    if (!lookup) return;
    this.currentLookup = null;
    clearTimeout(lookup.timeout);
    lookup.controller.abort();
  }

  private clearCurrentRetry() {
    if (this.currentRetry) clearTimeout(this.currentRetry.timer);
    this.currentRetry = null;
  }

  private async fetchTracks(ids: number[], signal: AbortSignal) {
    try {
      const tracks = await getTracksByIds(ids, signal);
      if (signal.aborted || !this.running) return true;
      for (const track of tracks) this.tracks.set(track.id, track);
    } catch (error) {
      if (signal.aborted || !this.running) return true;
      if (!(error instanceof ApiError && error.status === 404)) return false;
    }
    for (const id of ids) if (!this.tracks.has(id)) this.unavailableTracks.add(id);
    this.applyAudio();
    this.publish();
    return true;
  }

  private resolveTracks() {
    const session = this.snapshot?.session;
    if (!this.running || !session || this.needsFreshContext(this.snapshot)) return;
    const current = session.trackId;
    const relevant = new Set(session.queue);
    if (current !== null) relevant.add(current);
    for (const id of this.unavailableTracks) if (!relevant.has(id)) this.unavailableTracks.delete(id);

    // Keep at most one foreground lookup and one bulk lookup. A remote track
    // change must not wait for an old selection or hundreds of queue entries.
    if (this.currentLookup && (current !== this.currentLookup.id || this.tracks.has(current))) this.cancelCurrentLookup();
    if (current !== null && !this.tracks.has(current) && !this.unavailableTracks.has(current)) {
      if (this.currentRetry && this.currentRetry.id !== current) this.clearCurrentRetry();
      if (this.currentLookup || this.currentRetry?.timer) return;
      const controller = new AbortController();
      const lookup = { id: current, controller, timeout: window.setTimeout(() => controller.abort(), currentLookupTimeout) };
      this.currentLookup = lookup;
      void this.fetchTracks([current], controller.signal).then(ok => {
        if (this.currentLookup !== lookup) return;
        clearTimeout(lookup.timeout);
        this.currentLookup = null;
        if (ok && !controller.signal.aborted) {
          this.clearCurrentRetry();
          this.resolveTracks();
          return;
        }
        // Never block the audible track until the next heartbeat after an
        // intermittent catalog error. Keep one bounded foreground retry.
        const delay = this.currentRetry ? Math.min(maxCurrentLookupRetry, this.currentRetry.delay * 2) : firstCurrentLookupRetry;
        const retry = { id: current, delay, timer: 0 };
        this.currentRetry = retry;
        retry.timer = window.setTimeout(() => {
          if (this.currentRetry !== retry) return;
          retry.timer = 0;
          this.resolveTracks();
        }, delay);
      });
      return;
    }
    this.clearCurrentRetry();

    if (this.catalogRequestPending || performance.now() < this.nextCatalogAttempt) return;
    const missing = [...relevant].filter(id => !this.tracks.has(id) && !this.unavailableTracks.has(id)).slice(0, queueLimit);
    if (!missing.length) return;
    this.catalogRequestPending = true;
    void this.fetchTracks(missing, this.abort.signal).then(ok => {
      this.catalogRequestPending = false;
      if (!ok) this.nextCatalogAttempt = performance.now() + 8_000;
      this.resolveTracks();
    });
  }

  private applyAudio(movePosition = false, retry = false) {
    const snapshot = this.snapshot;
    if (!snapshot || !this.hasLease()) {
      this.stopAudio();
      const session = snapshot?.session;
      if (this.running && session?.pendingDeviceId === this.deviceId && session.trackId !== null) {
        const track = this.tracks.get(session.trackId);
        if (track) this.prepareAudio(track, session.position);
        else if (this.prepared?.handoff) this.clearPreparedAudio();
      } else if (this.prepared?.handoff && (session?.activeDeviceId !== this.deviceId ||
          session.pendingDeviceId || session.trackId !== this.prepared.track.id)) {
        this.clearPreparedAudio();
      }
      return;
    }
    if (this.trackPreview) return;
    const { trackId } = snapshot.session;
    const track = trackId === null ? undefined : this.tracks.get(trackId);
    if (!track) {
      const timing = this.playbackTiming;
      this.stopAudio();
      if (timing?.trackId === trackId) this.playbackTiming = timing;
      return;
    }
    const ended = this.endedSession !== null && sameTimeline(this.endedSession, snapshot.session);
    const playing = (this.transportPlaying(snapshot) ?? (!this.pauseOnRestore && this.isPlaying(snapshot))) && !ended;
    const prepared = this.engineTrackId !== track.id && (playing || this.prepared?.handoff)
      ? this.takePreparedAudio(track) : undefined;
    const engine = this.engine ?? this.createEngine(prepared);
    if (this.engineTrackId !== track.id) {
      if (this.prepared && !this.prepared.handoff) this.clearPreparedAudio();
      this.engineTrackId = track.id;
      this.needsGesture = false;
      this.engineShouldPlay = playing;
      const position = this.startPosition ?? this.position();
      this.startPosition = undefined;
      engine.load(track, { position, playing, prepared });
      return;
    }
    if (movePosition) {
      engine.seekTo(this.startPosition ?? this.position());
      this.startPosition = undefined;
    }
    if (playing === this.engineShouldPlay && !retry) return;
    this.engineShouldPlay = playing;
    if (!playing && this.engineStatus !== 'paused') {
      engine.pause();
    } else if (playing && !this.needsGesture && (retry || this.engineStatus !== 'error')) engine.resume();
  }

  private createEngine(audio?: HTMLAudioElement) {
    const engine = new AudioEngine({
      canPlay: () => this.hasLease(),
      onStatus: (status) => {
        if (this.engine !== engine) return;
        this.engineStatus = status;
        const timing = this.playbackTiming;
        if (timing?.trackId === this.engineTrackId && (status === 'playing' || status === 'error')) {
          if (status === 'playing') recordPlaybackTiming(timing.name, timing.startedAt);
          this.playbackTiming = null;
        }
        this.publish();
      },
      onDuration: (duration) => {
        if (this.engine !== engine) return;
        this.engineDuration = duration;
        this.publish();
      },
      onProgress: () => { if (this.engine === engine) this.publishProgress(); },
      onEnded: () => {
        if (this.engine !== engine || !this.hasLease() || !this.snapshot || this.engineTrackId === null) return;
        const trackId = this.engineTrackId;
        const preview = this.trackPreview;
        if (preview) preview.ended = true;
        const ended = this.snapshot.session;
        const seekId = this.pendingSeek?.id;
        if (!preview) this.endedSession = ended;
        this.engineShouldPlay = false;
        const nextId = ended.endedTrackId;
        const timing = nextId == null ? null : this.beginPlaybackTiming(nextId, 'ended-to-playing');
        // A known successor can start loading on the current lease even if it
        // was not prebuffered. Reuse the same guarded preview/rollback as Next.
        const next = nextId == null ? undefined : this.tracks.get(nextId);
        const nextPreview = !preview && next ? this.previewTrack(next, undefined, ended.queue) : null;
        this.send(({ session }) => this.hasLease() &&
          (preview ? this.endedSession !== null && sameTimeline(this.endedSession, session) && session.trackId === trackId
            : sameTimeline(ended, session) || (seekId !== undefined && session.timelineRevision === seekId))
          ? { type: 'ended', trackId } : null, (failed) => {
          if (failed || this.snapshot?.session.trackId !== nextId) this.cancelPlaybackTiming(timing);
          this.finishPreview(nextPreview, failed);
        }, true, nextPreview);
      },
      onPlaybackBlocked: () => {
        if (this.engine !== engine) return;
        this.needsGesture = true;
        const trackId = this.engineTrackId;
        const position = this.engineDuration ? engine.currentTime : this.position();
        this.send((snapshot) => this.needsGesture && this.hasLease() && snapshot.session.trackId === trackId && this.isPlaying(snapshot)
          ? { type: 'pause', position } : null);
        this.publish();
      },
      onMediaPlay: this.retryPlayback,
      onMediaPause: () => {
        if (this.engineTrackId !== null) this.setPlaying(this.engineTrackId, false);
      },
      onMediaSeek: (position) => this.queueSeek(position),
      onNext: this.playNext,
      onPrevious: this.playPrev,
    }, this.volume, audio);
    this.engine = engine;
    return engine;
  }

  private stopAudio(trackId?: number | null) {
    if (!this.engine) return undefined;
    const engine = this.engine;
    const position = trackId === undefined || this.engineTrackId === trackId ? engine.currentTime : undefined;
    this.engine = null;
    this.clearPreparedAudio();
    this.playbackTiming = null;
    this.trackPreview = null;
    this.engineTrackId = null;
    this.engineStatus = 'idle';
    this.engineShouldPlay = false;
    this.engineDuration = 0;
    this.needsGesture = false;
    this.endedSession = null;
    this.transport = null;
    this.sentTransport = null;
    if (this.pendingSeek?.local) this.cancelSeeks();
    engine.dispose();
    return position;
  }

  private publish() {
    const snapshot = this.snapshot;
    const session = snapshot?.session;
    const coldStart = !snapshot || this.needsFreshContext(snapshot);
    const trackId = coldStart ? null : this.trackPreview?.track.id ?? session?.trackId;
    const currentTrack = trackId == null ? null : this.tracks.get(trackId) ?? null;
    const resolvedQueue = (coldStart ? [] : session?.queue ?? []).flatMap((id) => {
      const track = this.tracks.get(id);
      return track ? [track] : [];
    });
    const previousQueue = this.view.queue;
    const queue = previousQueue.length === resolvedQueue.length && previousQueue.every((track, index) => track === resolvedQueue[index])
      ? previousQueue : resolvedQueue;
    const local = this.hasLease();
    const duration = coldStart ? 0 : (local ? this.engineDuration : 0) ||
      (this.trackPreview ? currentTrack?.duration : session?.duration ?? currentTrack?.duration) || 0;
    const needsConfirmation = this.needsOwnerConfirmation(snapshot);
    const outputConfirmation = needsConfirmation ? this.ownerCheckTimedOut() ? 'unconfirmed' : 'checking' : null;
    const remotePlaying = snapshot && !needsConfirmation && !this.pauseOnRestore && this.isPlaying(snapshot);
    const startup = this.startupOutput;
    const devices = snapshot && (this.registered || !snapshot.confirmsOwnerPresence) ? snapshot.devices.filter(device =>
      device.online && (device.id === this.deviceId || (!coldStart || !this.earlierConnections.has(device.id) ||
        device.lastSeenAt > this.earlierConnections.get(device.id)!) &&
        (device.id !== startup?.deviceId || (session?.activeDeviceId !== device.id && device.lastSeenAt > startup.lastSeenAt))))
      : initialPlaybackView.devices;
    const status = currentTrack ? local && this.engine ? this.engineStatus : remotePlaying ? 'playing' : 'paused' : 'idle';
    const pendingPlayTrackId = this.pendingPlay?.trackId ?? null;

    const next: PlaybackView = {
      currentTrack, queue, queueIndex: queue.findIndex((track) => track.id === trackId),
      status,
      duration, shuffle: coldStart ? false : session?.shuffle ?? false, repeat: coldStart ? 'none' : session?.repeat ?? 'none',
      mode: local ? 'active' : 'remote', connection: this.connection,
      devices: sameDevices(this.view.devices, devices) ? this.view.devices : devices,
      activeDeviceId: !coldStart && (local || (session?.leaseUntil ?? 0) > this.serverNow) ? session?.activeDeviceId ?? null : null,
      pendingDeviceId: !coldStart || session?.pendingDeviceId === this.deviceId ? session?.pendingDeviceId ?? null : null,
      outputConfirmation, coldStart,
      pendingPlayTrackId: trackId === pendingPlayTrackId && (status === 'playing' || this.needsGesture) ? null : pendingPlayTrackId,
      needsGesture: this.needsGesture,
      notice: this.notice,
    };
    if ((Object.keys(next) as (keyof PlaybackView)[]).some(key => this.view[key] !== next[key])) {
      this.view = next;
      for (const listener of this.listeners) listener();
    }
    this.publishProgress();
  }

  private publishProgress() {
    const { duration } = this.view;
    const seek = this.pendingSeek;
    const position = this.hasLease() && this.engine && this.engineDuration
      ? this.engine.currentTime : seek?.position ??
        (this.view.outputConfirmation ? this.snapshot?.session.position ?? 0 : this.position());
    this.progress.set(duration ? Math.min(1, Math.max(0, position / duration)) : 0);
  }
}
