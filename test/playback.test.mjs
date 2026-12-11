import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const fixtureUrl = 'https://underlab.test';
const [bundle] = await build({
  configFile: false,
  logLevel: 'silent',
  define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify(fixtureUrl) },
  build: {
    write: false,
    minify: false,
    lib: { entry: fileURLToPath(new URL('./fixtures/player.ts', import.meta.url)), formats: ['es'] },
  },
});
const code = bundle.output.find((file) => file.type === 'chunk').code;
const { AudioEngine, createPlaybackIdentity, PlaybackSession, getTracksByIds } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

function setGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

test('page identities are new even if the browser copies or blocks tab storage', (t) => {
  const forbid = () => { throw new Error('device identity must not consult browser storage or locks'); };
  Object.defineProperty(globalThis, 'sessionStorage', { get: forbid, configurable: true });
  t.after(() => { delete globalThis.sessionStorage; });
  setGlobal(t, 'navigator', { get locks() { return forbid(); } });
  const first = createPlaybackIdentity();
  const second = createPlaybackIdentity();
  assert.notEqual(first.deviceId, second.deviceId);
  assert.notEqual(first.deviceKey, second.deviceKey);
  assert.match(first.deviceId, /^[0-9a-f-]{36}$/);
  assert.match(first.deviceKey, /^[0-9a-f]{64}$/);
});

function browser(t) {
  const players = [];
  const makePlayer = (id, tracks = [track]) => {
    const player = new PlaybackSession('fixture', { deviceId: id, deviceKey: 'fixture-key' }, id, 'browser', 1, noop);
    player.rememberCatalog(tracks);
    player.start();
    players.push(player);
    return player;
  };
  t.after(() => { for (const player of players) player.dispose(false); });
  const host = Object.assign(new EventTarget(), { setTimeout: globalThis.setTimeout, setInterval, location: new URL(fixtureUrl) });
  const document = Object.assign(new EventTarget(), { hidden: false });
  const audible = new Set();
  const playCalls = [];
  const seekCalls = [];
  const pauseCalls = [];
  const loadCalls = [];
  let nextError;

  class FakeAudio extends EventTarget {
    src = '';
    time = 0;
    get currentTime() { return this.time; }
    set currentTime(value) { this.time = value; seekCalls.push(value); }
    duration = 120;
    readyState = 4;
    bufferedUntil = 0;
    get buffered() {
      return { length: this.bufferedUntil > 0 ? 1 : 0, start: () => 0, end: () => this.bufferedUntil };
    }
    playbackRate = 1;
    paused = true;
    ended = false;
    error = null;

    load() {
      loadCalls.push(this.src);
      audible.delete(this);
      this.paused = true;
      this.time = 0;
      this.bufferedUntil = 0;
      this.error = null;
      this.ended = false;
      this.dispatchEvent(new Event('durationchange'));
      if (this.src) this.dispatchEvent(new Event('canplay'));
    }
    play() {
      assert.ok(this.src, 'audio requires a real source');
      playCalls.push(this.src);
      if (nextError) {
        const error = nextError;
        nextError = undefined;
        return Promise.reject(error);
      }
      audible.add(this);
      assert.equal(audible.size, 1, 'multiple audible outputs');
      this.paused = false;
      this.ended = false;
      queueMicrotask(() => this.dispatchEvent(new Event('playing')));
      return Promise.resolve();
    }
    pause() {
      pauseCalls.push(this.src);
      audible.delete(this);
      this.paused = true;
      this.dispatchEvent(new Event('pause'));
    }
    removeAttribute() { this.src = ''; }
  }

  setGlobal(t, 'window', host);
  setGlobal(t, 'document', document);
  setGlobal(t, 'Audio', FakeAudio);
  return { host, document, audible, playCalls, seekCalls, pauseCalls, loadCalls, makePlayer, blockNextPlay: () => {
    nextError = new DOMException('User gesture required', 'NotAllowedError');
  } };
}

const track = { id: 8, title: 'The test track', artist: 'Artist', duration: 120, streamUrl: `${fixtureUrl}/audio/8` };
const noop = () => {};

test('public storage media starts from the catalog URL and legacy media keeps the API route', async (t) => {
  const { playCalls } = browser(t);
  const publicUrl = 'https://storage.example.test/storage/v1/object/public/tracks/test.mp3';
  setGlobal(t, 'fetch', async () => Response.json([
    { id: 1, streamUrl: publicUrl },
    { id: 2, streamUrl: null },
    { id: 3, streamUrl: 'javascript:alert(1)' },
    { id: 4 },
  ]));
  const tracks = await getTracksByIds([1, 2, 3, 4], new AbortController().signal);
  const engine = new AudioEngine({
    onStatus: noop, onProgress: noop, onDuration: noop, onEnded: noop, onNext: noop, onPrevious: noop,
  }, 1);
  for (const item of tracks) engine.load(item);
  assert.deepEqual(playCalls, [publicUrl, ...[2, 3, 4].map(id => `${fixtureUrl}/tracks/${id}/stream`)]);
  engine.dispose();
});

test('AudioEngine plays only a prepared source and an authorized playback attempt', async (t) => {
  const { audible, blockNextPlay, playCalls } = browser(t);
  let permitted = false;
  let blocked = false;
  const engine = new AudioEngine({
    onStatus: noop, onProgress: noop, onDuration: noop, onEnded: noop, onNext: noop, onPrevious: noop,
    canPlay: () => permitted, onPlaybackBlocked: () => { blocked = true; },
  }, 1);
  t.after(() => engine.dispose());
  engine.resume();
  engine.load(track, { playing: false, position: 17 });
  engine.resume();
  assert.equal(playCalls.length, 0);
  permitted = true;
  blockNextPlay();
  engine.resume();
  await setImmediate();
  assert.equal(blocked, true);
  assert.equal(audible.size, 0);
  engine.resume();
  assert.equal(engine.currentTime, 17);
  assert.equal(audible.size, 1);

  const [audio] = audible;
  audio.time = 24;
  audio.error = { code: 2 };
  audio.paused = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('error'));
  engine.resume();
  assert.equal(engine.currentTime, 24, 'reloading a failed source preserves its position');
  assert.equal(audible.size, 1);
});

function server(t, audible, delayRequest, delayResponse, legacy = false) {
  const devices = new Map();
  const streams = new Set();
  const commands = [];
  const detaches = [];
  const detachedIds = new Set();
  const handoffWaiters = new Set();
  const text = new TextEncoder();
  const session = {
    version: 0, activeDeviceId: null, pendingDeviceId: null, ownerEpoch: null, trackId: null, duration: 120,
    position: 0, positionAt: 0, timelineRevision: null,
    queue: [], queueIndex: -1, playing: false, shuffle: false, repeat: 'none',
  };
  let reachable = true;
  let expiredOwner = false;
  let expiredLeaseUntil = 0;
  let eventsAvailable = true;
  let witnessAvailable = true;
  let eventConnections = 0;
  let projectedExtra = 0;
  let lastServerTime = 0;
  let shuffledTrackIds = [];
  const missingTracks = new Set();
  const nextCandidates = (snapshot, ended = false) => {
    const order = snapshot.shuffle && shuffledTrackIds.length === snapshot.queue.length ? shuffledTrackIds : snapshot.queue;
    if (ended && snapshot.repeat === 'one') return [snapshot.trackId];
    const index = order.indexOf(snapshot.trackId);
    return ended && snapshot.repeat === 'none' ? order.slice(index + 1)
      : order.slice(index + 1).concat(order.slice(0, index + 1));
  };
  const status = () => {
    const serverTime = lastServerTime = Math.max(Date.now(), lastServerTime + 1);
    const snapshot = { ...session, leaseUntil: session.activeDeviceId && (expiredOwner ? expiredLeaseUntil : serverTime + 30_000) };
    if (expiredOwner) snapshot.playing = false;
    if (legacy) {
      delete snapshot.timelineRevision;
      delete snapshot.ownerEpoch;
    } else {
      snapshot.anchorPosition = snapshot.position;
      snapshot.nextTrackId = nextCandidates(snapshot)[0] ?? null;
      snapshot.previousTrackId = snapshot.queue[Math.max(0, snapshot.queueIndex - 1)] ?? null;
      snapshot.endedTrackId = nextCandidates(snapshot, true)[0] ?? null;
    }
    if (snapshot.playing && !snapshot.pendingDeviceId) snapshot.position += projectedExtra;
    return { serverTime, session: snapshot, devices: [...devices.values()], ...(!legacy && { confirmsOwnerPresence: true }) };
  };
  const emit = (snapshot = status()) => {
    for (const stream of streams) stream.enqueue(text.encode(`event: session\ndata: ${JSON.stringify(snapshot)}\n\n`));
  };

  setGlobal(t, 'fetch', async (requestUrl, parameters = {}) => {
    const url = new URL(requestUrl);
    assert.equal(new Headers(parameters.headers).get('Authorization'), 'Bearer fixture');
    assert.equal(url.search, '');
    if (!reachable) throw new TypeError('Offline');
    if (url.pathname === '/playback/events') {
      eventConnections++;
      if (!eventsAvailable) return Response.json({}, { status: 503 });
      const body = new ReadableStream({ start(stream) {
        streams.add(stream);
        parameters.signal.addEventListener('abort', () => { if (streams.delete(stream)) stream.close(); }, { once: true });
        emit(status());
      } });
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    }

    const body = parameters.body ? JSON.parse(parameters.body) : {};
    if (body.command) commands.push(body.command);
    if (delayRequest) {
      const rejected = await delayRequest(url.pathname, parameters.signal, body);
      if (rejected) return rejected;
    }
    if (url.pathname === '/playback/devices') {
      assert.equal(body.supportsOwnerEpoch, true);
      if (detachedIds.has(body.deviceId)) return Response.json({}, { status: 410 });
      devices.set(body.deviceId, { id: body.deviceId, name: body.name, online: true, platform: body.platform, lastSeenAt: Date.now() });
      emit();
    } else if (url.pathname === '/playback/detach') {
      assert.equal(parameters.keepalive, true, 'detach on close is best-effort keepalive');
      if (legacy) return Response.json({}, { status: 404 });
      detaches.push(body);
      detachedIds.add(body.deviceId);
      devices.delete(body.deviceId);
      if (body.deviceId === session.activeDeviceId && body.ownerEpoch === session.ownerEpoch) {
        assert.equal(audible.size, 0, 'old player stops before giving up its permit');
        if (body.expectedVersion === session.version && body.position !== undefined) session.position = body.position;
        session.activeDeviceId = null;
        session.ownerEpoch = null;
        session.playing = false;
        session.version++;
      }
      if (![...devices.values()].some(device => device.online) && (!session.activeDeviceId || expiredOwner)) {
        Object.assign(session, { trackId: null, queue: [], queueIndex: -1, position: 0, shuffle: false, repeat: 'none' });
      }
      emit();
    } else if (url.pathname === '/playback/command') {
      const { command, deviceId } = body;
      if (body.expectedVersion !== session.version || (!legacy && deviceId === session.activeDeviceId &&
          body.ownerEpoch !== session.ownerEpoch)) return Response.json({ snapshot: status() }, { status: 409 });
      if (command.type === 'play') {
        if (command.freshStart && session.activeDeviceId && session.activeDeviceId !== deviceId && !expiredOwner) {
          return Response.json({ snapshot: status() }, { status: 409 });
        }
        if (command.freshStart) {
          assert.ok(command.trackId && command.queue?.includes(command.trackId), 'a cold start has explicit new selection');
          session.shuffle = false;
          session.repeat = 'none';
        }
        if (command.freshStart || session.trackId !== (command.trackId ?? session.trackId)) {
          session.position = 0;
          session.positionAt = Date.now();
          session.timelineRevision = crypto.randomUUID();
        }
        if (session.activeDeviceId === null || expiredOwner) {
          session.activeDeviceId = deviceId;
          session.ownerEpoch = crypto.randomUUID();
          expiredOwner = false;
        }
        session.trackId = command.trackId ?? session.trackId;
        session.queue = command.queue ?? session.queue;
        session.queueIndex = session.queue.indexOf(session.trackId);
        session.playing = true;
      } else if (command.type === 'transfer') {
        session.pendingDeviceId = command.targetDeviceId;
      } else if (command.type === 'pause' || command.type === 'release') {
        session.playing = false;
        if (command.type === 'release') {
          session.activeDeviceId = null;
          session.ownerEpoch = null;
        }
        session.position = command.position ?? session.position;
        session.positionAt = Date.now();
      } else if (command.type === 'seek') {
        session.position = command.position;
        session.positionAt = Date.now();
        session.timelineRevision = command.seekId ?? crypto.randomUUID();
      } else if (command.type === 'setShuffle') {
        session.shuffle = command.shuffle;
      } else if (command.type === 'setRepeat') {
        session.repeat = command.repeat;
      } else if (command.type === 'previous') {
        if (command.skipRestart || session.position + projectedExtra <= 3) {
          session.queueIndex = Math.max(0, session.queueIndex - 1);
          session.trackId = session.queue[session.queueIndex];
        }
        session.position = 0;
        session.positionAt = Date.now();
        session.timelineRevision = crypto.randomUUID();
      } else if (command.type === 'next' || command.type === 'ended') {
        const fromEnded = command.type === 'ended';
        const selected = nextCandidates(session, fromEnded).find(id => !missingTracks.has(id));
        if (selected !== undefined) {
          session.queueIndex = session.queue.indexOf(selected);
          session.trackId = selected;
        } else {
          session.playing = false;
        }
        session.position = selected === undefined && fromEnded ? session.duration : 0;
        session.positionAt = Date.now();
        session.timelineRevision = crypto.randomUUID();
      }
      session.version++;
      emit();
    } else if (url.pathname === '/playback/ack') {
      assert.equal(session.activeDeviceId, body.deviceId);
      if (!legacy) assert.equal(body.ownerEpoch, session.ownerEpoch);
      assert.equal(audible.size, 0, 'old output paused before acknowledgement');
      session.activeDeviceId = session.pendingDeviceId;
      session.pendingDeviceId = null;
      session.ownerEpoch = crypto.randomUUID();
      session.position = body.position ?? session.position;
      session.timelineRevision = crypto.randomUUID();
      session.version++;
      emit();
      for (const complete of handoffWaiters) complete();
    } else if (url.pathname === '/playback/heartbeat' && body.waitForHandoff && session.pendingDeviceId === body.deviceId) {
      await new Promise((resolve) => {
        const complete = () => { handoffWaiters.delete(complete); resolve(); };
        handoffWaiters.add(complete);
        parameters.signal.addEventListener('abort', complete, { once: true });
      });
    }
    const snapshot = status();
    if (!legacy && witnessAvailable && url.pathname === '/playback/heartbeat' && !session.pendingDeviceId &&
        body.deviceId === session.activeDeviceId && body.ownerEpoch === session.ownerEpoch && body.observedDeviceIds?.length) {
      snapshot.ownerPresence = { deviceId: body.deviceId, ownerEpoch: body.ownerEpoch, observedDeviceIds: body.observedDeviceIds };
      emit(snapshot);
    }
    if (delayResponse) {
      const rejected = await delayResponse(url.pathname, body, parameters.signal);
      if (rejected) return rejected;
    }
    return Response.json(snapshot);
  });
  return {
    session, status, emit, commands, detaches,
    addOffline(id) {
      devices.set(id, { id, name: 'Old tab', platform: 'browser', online: false });
      emit();
    },
    get activeStreams() { return streams.size; },
    get eventConnections() { return eventConnections; },
    closeEvents() {
      for (const stream of streams) stream.close();
      streams.clear();
    },
    setEventsAvailable: (value) => { eventsAvailable = value; },
    setShuffleOrder: (ids) => { shuffledTrackIds = ids; },
    removeTrack: (id) => { missingTracks.add(id); },
    setWitnessAvailable: (value) => { witnessAvailable = value; },
    expireOwner() {
      // Time passes while the persisted deadline stays unchanged.
      expiredLeaseUntil = lastServerTime + 30_000;
      lastServerTime = expiredLeaseUntil;
      expiredOwner = true;
      emit();
    },
    get waitingHandoffs() { return handoffWaiters.size; },
    setProjectedExtra: (value) => { projectedExtra = value; },
    setReachable: (value) => { reachable = value; },
  };
}

function pageEvent(name, persisted) {
  return Object.assign(new Event(name), { persisted });
}

test('closing a controller removes it without pausing or transferring the active output', async (t) => {
  const { audible, makePlayer } = browser(t);
  const api = server(t, audible);
  const desktop = makePlayer('desktop');
  const controller = makePlayer('phone');
  await eventually(() => desktop.getView().devices.length === 2, 'connected two live pages');
  api.addOffline('stale');
  await setImmediate();
  assert.deepEqual(desktop.getView().devices.map(item => item.id).sort(), ['desktop', 'phone']);
  desktop.play(track);
  await eventually(() => controller.getView().status === 'playing' && audible.size === 1, 'one current audio output');
  const epoch = api.session.ownerEpoch;
  const version = api.session.version;

  controller.dispose();
  await eventually(() => api.detaches.length === 1 && desktop.getView().devices.length === 1, 'controller left live roster');
  assert.equal(api.detaches[0].deviceId, 'phone');
  assert.equal(api.detaches[0].ownerEpoch, undefined);
  assert.equal(api.session.ownerEpoch, epoch);
  assert.equal(api.session.version, version);
  assert.equal(api.session.activeDeviceId, 'desktop');
  assert.equal(audible.size, 1);
});

test('a close before registration replies still prevents a late ghost connection', async (t) => {
  const { host, audible, makePlayer } = browser(t);
  let deliverRegistration;
  const api = server(t, audible, (_path, _signal, body) => {
    if (body.name) return new Promise(resolve => { deliverRegistration = resolve; });
  });
  makePlayer('closing');
  await eventually(() => deliverRegistration, 'registration sent but not processed');
  host.dispatchEvent(pageEvent('pagehide', false));
  await eventually(() => api.detaches.length === 1, 'unload sent keepalive before it knew the session');
  assert.equal(api.detaches[0].deviceId, 'closing');
  deliverRegistration();
  await setImmediate();
  assert.deepEqual(api.status().devices, []);
  assert.equal(audible.size, 0);
});

test('closing the last page ends playback; reloading starts empty and needs explicit Play', async (t) => {
  const { host, audible, makePlayer } = browser(t);
  const api = server(t, audible);
  const second = { ...track, id: 17, streamUrl: fixtureUrl + '/audio/17' };
  const tracks = [track, second];
  const desktop = makePlayer('before-reload', tracks);
  await eventually(() => desktop.getView().devices.length === 1, 'connected');
  desktop.play(track, tracks);
  await eventually(() => audible.size === 1, 'playing');
  const [audio] = audible;
  audio.time = 37;
  const epoch = api.session.ownerEpoch;
  host.dispatchEvent(pageEvent('pagehide', false));
  assert.equal(audible.size, 0);
  await eventually(() => api.detaches.length === 1 && !api.session.playing, 'server paused on detach');
  assert.equal(api.detaches[0].ownerEpoch, epoch);
  assert.equal(api.detaches[0].position, 37);
  assert.equal(api.session.activeDeviceId, null);

  assert.equal(api.session.trackId, null, 'the last connection releases the old context');
  assert.deepEqual(api.session.queue, []);
  const reloaded = makePlayer('after-reload', tracks);
  await eventually(() => reloaded.getView().devices.length === 1, 'reloaded registered as the only connection');
  assert.equal(reloaded.getView().currentTrack, null);
  assert.deepEqual(reloaded.getView().queue, []);
  assert.equal(reloaded.getView().status, 'idle');
  assert.equal(reloaded.progress.get(), 0);
  assert.equal(audible.size, 0);
  reloaded.play(second);
  await eventually(() => audible.size === 1 && api.session.activeDeviceId === 'after-reload', 'manual Play creates a new output');
  assert.notEqual(api.session.ownerEpoch, epoch);
  assert.equal(api.commands.at(-1).freshStart, true);
  assert.deepEqual(api.session.queue, [second.id], 'the earlier queue was not copied');
  assert.equal([...audible][0].currentTime, 0);
});

test('background and BFCache do not detach; a suspended output restores on pause', async (t) => {
  const { host, document, audible, makePlayer } = browser(t);
  let deliverPause;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type === 'pause') return new Promise(resolve => {
      deliverPause = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const desktop = makePlayer('desktop');
  await eventually(() => desktop.getView().devices.length === 1, 'connected');
  desktop.play(track);
  await eventually(() => audible.size === 1, 'playing');
  const [audio] = audible;
  audio.time = 26;
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audible.size, 1, 'hiding a tab is not closing or freezing it');
  assert.equal(api.detaches.length, 0);

  host.dispatchEvent(pageEvent('pagehide', true));
  assert.equal(audible.size, 0);
  assert.equal(api.detaches.length, 0, 'cached page retains its connection id');
  document.hidden = false;
  host.dispatchEvent(pageEvent('pageshow', true));
  await eventually(() => deliverPause && desktop.getView().mode === 'active', 'restored page confirms its old permit');
  assert.equal(api.session.playing, true, 'pause is still in flight');
  assert.equal(desktop.getView().status, 'paused');
  assert.equal(audible.size, 0, 'lease confirmation alone cannot restart suspended output');
  deliverPause();
  await eventually(() => !api.session.playing && api.session.position === 26, 'restore stores the stopped position');
  assert.deepEqual(desktop.getView().devices.map(item => item.id), ['desktop']);
  desktop.play(track);
  await eventually(() => api.session.playing && audible.size === 1, 'manual Play resumes');
});

test('an old heartbeat reply cannot authorize playback under a new owner epoch', async (t) => {
  const { host, audible, makePlayer } = browser(t);
  let staleEpoch, freshEpoch, releaseStale, releaseFresh;
  const hold = (signal, assign) => new Promise(resolve => {
    assign(resolve);
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const api = server(t, audible, (path, signal, body) => {
    if (path !== '/playback/heartbeat') return;
    if (freshEpoch && body.ownerEpoch === freshEpoch) return hold(signal, resolve => { releaseFresh = resolve; });
    if (staleEpoch && body.ownerEpoch === staleEpoch) return hold(signal, resolve => { releaseStale = resolve; });
  });
  const desktop = makePlayer('desktop');
  await eventually(() => desktop.getView().devices.length === 1, 'connected');
  desktop.play(track);
  await eventually(() => audible.size === 1, 'playing');
  staleEpoch = api.session.ownerEpoch;
  host.dispatchEvent(new Event('online'));
  await eventually(() => releaseStale, 'heartbeat sent with original epoch');
  // Simulate A -> B -> A while the original request is delayed before it reached the DB.
  freshEpoch = api.session.ownerEpoch = crypto.randomUUID();
  api.session.version += 4;
  api.session.timelineRevision = crypto.randomUUID();
  api.emit();
  await eventually(() => audible.size === 0, 'new snapshot invalidates local permission');
  releaseStale();
  await eventually(() => releaseFresh, 'fresh heartbeat echoes the new epoch');
  assert.equal(audible.size, 0, 'response to an old epoch cannot confirm the new lease');
  releaseFresh();
  await eventually(() => audible.size === 1 && desktop.getView().mode === 'active', 'fresh confirmation allows audio');
});

test('abrupt reopen stays empty despite a stale owner; the first valid Play chooses a fresh queue', async (t) => {
  const { audible, makePlayer } = browser(t);
  const api = server(t, audible);
  const old = makePlayer('old-webview');
  old.play(track);
  await eventually(() => audible.size === 1 && api.session.playing, 'old page was playing');
  const epoch = api.session.ownerEpoch;
  old.dispose(false); // abrupt exit; keepalive detach was not delivered
  assert.equal(audible.size, 0);
  const next = { ...track, id: 18, streamUrl: fixtureUrl + '/audio/18' };
  const reopened = makePlayer('new-webview', [track, next]);
  await eventually(() => reopened.getView().devices.some(device => device.id === 'new-webview'), 'registered');
  assert.equal(reopened.getView().currentTrack, null, 'the old stored track is not restored');
  assert.deepEqual(reopened.getView().queue, []);
  assert.equal(reopened.getView().status, 'idle', 'do not present an unconfirmed owner as playing');
  assert.equal(reopened.getView().outputConfirmation, 'checking');
  assert.deepEqual(reopened.getView().devices.map(item => item.id), ['new-webview']);
  const delayed = api.status();
  api.emit({ ...delayed, ownerPresence: {
    deviceId: 'old-webview', ownerEpoch: epoch, observedDeviceIds: ['some-prior-page'],
  } });
  await setImmediate();
  assert.equal(reopened.getView().outputConfirmation, 'checking', 'a pre-join renewal could not see this page id');
  api.emit({ ...api.status(), ownerPresence: {
    deviceId: 'old-webview', ownerEpoch: crypto.randomUUID(), observedDeviceIds: ['new-webview'],
  } });
  await setImmediate();
  assert.equal(reopened.getView().outputConfirmation, 'checking', 'the old epoch cannot confirm another permit');
  assert.equal(api.session.activeDeviceId, 'old-webview', 'UI does not prematurely revoke the real lease');
  assert.equal(reopened.getView().activeDeviceId, null);
  assert.equal(audible.size, 0, 'no autoplay');
  reopened.play(next);
  await eventually(() => reopened.getView().notice, 'still live permit prevents a cold Play');
  assert.equal(api.session.activeDeviceId, 'old-webview');
  assert.equal(reopened.getView().currentTrack, null);
  api.expireOwner();
  await eventually(() => reopened.getView().outputConfirmation === null, 'old lease expired');
  reopened.play(next);
  await eventually(() => audible.size === 1 && api.session.activeDeviceId === 'new-webview', 'explicit Play after expiry');
  assert.deepEqual(api.session.queue, [next.id]);
  assert.equal(api.session.position, 0);
});

test('genuinely playing desktop confirms itself promptly to a new phone controller', async (t) => {
  const { audible, makePlayer } = browser(t);
  let deliverWitness;
  const api = server(t, audible, (path, signal, body) => {
    if (path === '/playback/heartbeat' && body.observedDeviceIds?.includes('phone')) return new Promise(resolve => {
      deliverWitness = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const desktop = makePlayer('desktop');
  desktop.play(track);
  await eventually(() => audible.size === 1 && api.session.playing, 'desktop playing');
  const phone = makePlayer('phone');
  await eventually(() => deliverWitness && phone.getView().outputConfirmation === 'checking', 'join triggers a fresh owner heartbeat');
  assert.equal(phone.getView().currentTrack, null, 'checkpoint stays hidden during initial verification');
  assert.equal(audible.size, 1, 'verification never interrupts the desktop');
  deliverWitness();
  await eventually(() => phone.getView().status === 'playing' && phone.getView().outputConfirmation === null,
    'same-epoch witness confirms this connection');
  assert.equal(phone.getView().activeDeviceId, 'desktop');
  assert.ok(phone.getView().devices.some(device => device.id === 'desktop'));
  phone.play(track);
  await eventually(() => !api.session.playing && audible.size === 0, 'confirmed phone control still pauses the PC');
});

test('mixed versions fall back to a bounded unknown state and Play never steals the lease', async (t) => {
  const { audible, makePlayer } = browser(t);
  const realNow = performance.now.bind(performance);
  let elapsed = 0;
  setGlobal(t, 'performance', { now: () => realNow() + elapsed });
  const api = server(t, audible);
  // A backend upgrade can precede refreshing the old page UI which owns the output.
  api.setWitnessAvailable(false);
  const desktop = makePlayer('legacy-owner');
  desktop.play(track);
  await eventually(() => audible.size === 1, 'legacy owner plays');
  const phone = makePlayer('new-phone');
  await eventually(() => phone.getView().outputConfirmation === 'checking', 'new phone cannot yet verify output');
  elapsed = 6_200;
  await eventually(() => phone.getView().outputConfirmation === 'unconfirmed', 'checking ends in an explicit unknown state');
  assert.equal(phone.getView().activeDeviceId, null, 'do not display an unseen owner as active');
  assert.equal(phone.getView().currentTrack, null);
  phone.play(track);
  await eventually(() => phone.getView().notice, 'fresh Play was explicitly attempted');
  assert.equal(api.commands.at(-1).type, 'play', 'opted to start fresh, not to pause an unseen owner');
  assert.equal(api.commands.at(-1).freshStart, true);
  assert.equal(api.session.activeDeviceId, 'legacy-owner', 'no implicit handoff');
  assert.equal(audible.size, 1);
});

test('cold Play of the same archived track ignores the old position, queue and playback flags', async (t) => {
  const { audible, makePlayer } = browser(t);
  const api = server(t, audible);
  Object.assign(api.session, { trackId: track.id, queue: [track.id, 99], queueIndex: 0, position: 48, shuffle: true, repeat: 'one' });
  const desktop = makePlayer('desktop');
  await eventually(() => desktop.getView().devices.length === 1, 'registration');
  assert.equal(desktop.getView().currentTrack, null);
  assert.deepEqual(desktop.getView().queue, []);
  desktop.play(track);
  await eventually(() => audible.size === 1 && desktop.getView().status === 'playing', 'explicit first Play');
  assert.equal(api.commands.at(-1).freshStart, true);
  assert.deepEqual(api.session.queue, [track.id]);
  assert.equal(api.session.position, 0);
  assert.equal(api.session.shuffle, false);
  assert.equal(api.session.repeat, 'none');
});

test('current-track lookup does not wait behind the queue or a superseded selection', async (t) => {
  const { audible, makePlayer } = browser(t);
  const api = server(t, audible);
  const request = globalThis.fetch;
  const rows = new Map([9, 10, 11, 12].map(id => [id, { ...track, id, streamUrl: fixtureUrl + '/audio/' + id }]));
  let releaseQueue;
  let slowTrackSignal;
  setGlobal(t, 'fetch', (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/tracks/by-ids') return request(input, init);
    const ids = url.searchParams.get('ids').split(',').map(Number);
    const result = () => Response.json(ids.map(id => rows.get(id)));
    if (ids.length > 1) return new Promise(resolve => {
      releaseQueue = () => resolve(result());
      init.signal.addEventListener('abort', releaseQueue, { once: true });
    });
    if (ids[0] === 11) return new Promise(resolve => {
      slowTrackSignal = init.signal;
      init.signal.addEventListener('abort', () => resolve(result()), { once: true });
    });
    return Promise.resolve(result());
  });

  const desktop = makePlayer('desktop', [track]);
  const phone = makePlayer('phone', [track, ...rows.values()]);
  await eventually(() => phone.getView().devices.length === 2, 'registered both players');
  desktop.play(track);
  await eventually(() => audible.size === 1 && phone.getView().status === 'playing', 'playing on desktop');
  api.session.queue = [track.id, 9, 10];
  api.session.version++;
  api.emit();
  await eventually(() => releaseQueue, 'old queue lookup started');
  const first = rows.get(11);
  const second = rows.get(12);
  phone.play(first, [first, second]);
  await eventually(() => slowTrackSignal, 'first selection started before the old queue completed');
  phone.play(second, [first, second]);
  await eventually(() => desktop.getView().currentTrack?.id === second.id && audible.size === 1,
    'new selection plays even when the previous track lookup is stalled');
  assert.equal(slowTrackSignal.aborted, true);
  assert.equal([...audible][0].src, second.streamUrl);
  releaseQueue();
  await setImmediate();
  assert.equal([...audible][0].src, second.streamUrl);
  assert.equal(phone.getView().mode, 'remote');
});

test('remote Next separates time queued, response headers, and database timings', async (t) => {
  const { audible, makePlayer } = browser(t);
  let releasePreviousResponse;
  const next = { ...track, id: 33, streamUrl: fixtureUrl + '/audio/33' };
  const tracks = [track, next];
  const api = server(t, audible, undefined, async (_path, body, signal) => {
    if (body.command?.type === 'setRepeat') return new Promise(resolve => {
      releasePreviousResponse = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    if (body.command?.type === 'next') {
      await setTimeout(85, undefined, { signal });
      return Response.json(api.status(), { headers: {
        'Server-Timing': 'auth;dur=3.0, tx;dur=18.3, catalog;dur=5.2, total;dur=35.0, unknown;dur=987.0',
      } });
    }
  });
  const desktop = makePlayer('desktop', tracks);
  const phone = makePlayer('phone', tracks);
  await eventually(() => phone.getView().devices.length === 2, 'registered both players');
  desktop.play(track, tracks);
  await eventually(() => phone.getView().status === 'playing', 'verified playback');
  phone.cycleRepeat();
  await eventually(() => releasePreviousResponse && phone.getView().repeat === 'all', 'previous command published; HTTP still waiting');
  phone.playNext();
  await setTimeout(120);
  assert.equal(api.commands.some(item => item.type === 'next'), false, 'a command still waits its turn on the controller');
  releasePreviousResponse();
  const measured = name => performance.getEntriesByName('playback:' + name).at(-1)?.duration;
  await eventually(() => measured('command-decode-next') !== undefined && api.session.trackId === next.id,
    'response and stage durations recorded');
  assert.ok(measured('command-queue-next') >= 110);
  assert.ok(measured('command-ready-next') >= 0);
  assert.ok(measured('command-headers-next') >= 75);
  assert.ok(measured('command-outside-api-next') >= 40);
  assert.ok(Math.abs(measured('server-next-catalog') - 5.2) < 0.001);
  assert.ok(Math.abs(measured('server-next-tx') - 18.3) < 0.001);
  assert.equal(measured('server-next-unknown'), undefined);
});

test('remote Previous preserves a second tap even when a restart and the network are slow', async (t) => {
  const { audible, makePlayer } = browser(t);
  let deliverRestart;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type === 'seek') return new Promise(resolve => {
      deliverRestart = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const second = { ...track, id: 21, streamUrl: fixtureUrl + '/audio/21' };
  const tracks = [track, second];
  const desktop = makePlayer('desktop', tracks);
  const phone = makePlayer('phone', tracks);
  await eventually(() => phone.getView().devices.length === 2, 'registered both players');
  desktop.play(second, tracks);
  await eventually(() => phone.getView().status === 'playing' && audible.size === 1, 'desktop playing second track');
  api.session.position = 30;
  const [audio] = audible;
  audio.time = 30;
  api.emit();
  await eventually(() => phone.progress.get() > .2, 'remote position updated');

  phone.playPrev();
  assert.equal(phone.progress.get(), 0, 'first tap shows the restart while it is in flight');
  await eventually(() => deliverRestart, 'restart request was sent');
  phone.playPrev();
  api.setProjectedExtra(7);
  deliverRestart();
  await eventually(() => desktop.getView().currentTrack?.id === track.id && [...audible][0]?.src === track.streamUrl,
    'second tap switches the PC to the previous track even after the 3s heuristic');
  assert.deepEqual(api.commands.slice(1).map(command => command.type), ['seek', 'previous']);
  assert.equal(api.commands.at(-1).skipRestart, true);
  assert.equal(api.session.activeDeviceId, 'desktop');
  assert.equal(phone.getView().mode, 'remote');
});

test('leased Previous restarts from the actual audio time and previews the prior track before the response', async (t) => {
  const { audible, makePlayer } = browser(t);
  let deliverRestart;
  let finishRestart;
  let deliverPrevious;
  const hold = (signal, assign) => new Promise(resolve => {
    assign(resolve);
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type === 'seek') return hold(signal, resolve => { deliverRestart = resolve; });
    if (body.command?.type === 'previous') return hold(signal, resolve => { deliverPrevious = resolve; });
  }, (_path, body, signal) => {
    if (body.command?.type === 'seek') return hold(signal, resolve => { finishRestart = resolve; });
  });
  const second = { ...track, id: 22, streamUrl: fixtureUrl + '/audio/22' };
  const desktop = makePlayer('desktop', [track, second]);
  desktop.play(second, [track, second]);
  await eventually(() => desktop.getView().status === 'playing', 'desktop playing second track');
  await setImmediate();
  const [audio] = audible;
  audio.time = 40;
  desktop.playPrev();
  assert.equal(audio.currentTime, 0, 'restart is synchronous even if the server still thinks it is near the start');
  await eventually(() => deliverRestart, 'restart request was sent');

  desktop.playPrev();
  assert.equal(audio.src, track.streamUrl, 'previous audio loads before even the restart response');
  audio.time = 1.25;
  deliverRestart();
  await eventually(() => finishRestart && api.session.position === 0, 'restart broadcast while HTTP response is held');
  await setImmediate();
  assert.equal(audio.src, track.streamUrl, 'earlier restart broadcast cannot interrupt the preview');
  assert.equal(audio.currentTime, 1.25);
  finishRestart();
  await eventually(() => deliverPrevious, 'previous command in flight');
  assert.equal(api.session.trackId, second.id);
  deliverPrevious();
  await eventually(() => api.session.trackId === track.id, 'previous persisted');
  assert.equal(audio.currentTime, 1.25, 'confirmation does not rewind the already-playing track');
});

test('active track metadata is retried promptly after a transient catalog failure', async (t) => {
  const { audible, makePlayer } = browser(t);
  const api = server(t, audible);
  const realFetch = globalThis.fetch;
  const second = { ...track, id: 23, streamUrl: fixtureUrl + '/audio/23' };
  let lookupCount = 0;
  setGlobal(t, 'fetch', (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/tracks/by-ids') return realFetch(input, init);
    assert.equal(url.searchParams.get('ids'), String(second.id));
    if (++lookupCount === 1) return Promise.resolve(Response.json({}, { status: 503 }));
    return Promise.resolve(Response.json([second]));
  });
  const desktop = makePlayer('desktop', [track]);
  const phone = makePlayer('phone', [track, second]);
  await eventually(() => phone.getView().devices.length === 2, 'registered both players');
  desktop.play(track);
  await eventually(() => phone.getView().status === 'playing' && audible.size === 1, 'initial playback');
  phone.play(second, [second]);
  await eventually(() => desktop.getView().currentTrack?.id === second.id && [...audible][0]?.src === second.streamUrl,
    'retry does not wait for the next heartbeat', 2_500);
  assert.equal(lookupCount, 2);
  assert.equal(api.session.activeDeviceId, 'desktop');
  assert.ok(performance.getEntriesByName('playback:snapshot-to-playing').at(-1)?.duration >= 700,
    'output timing includes the metadata retry, not just media decode');
});

test('leased output picks up remote commands promptly when only the event stream is unavailable', async (t) => {
  const { audible, makePlayer } = browser(t);
  const api = server(t, audible);
  const desktop = makePlayer('desktop');
  const phone = makePlayer('phone');
  await eventually(() => phone.getView().devices.length === 2, 'registered both players');
  desktop.play(track);
  await eventually(() => audible.size === 1 && phone.getView().status === 'playing', 'both saw desktop playing');
  api.setEventsAvailable(false);
  api.closeEvents();
  await setTimeout(100); // Let the first recovery refresh finish before the phone sends its next command.
  phone.play(track);
  await eventually(() => !api.session.playing, 'phone command accepted over HTTP');
  await eventually(() => audible.size === 0, 'active output polls without waiting four seconds', 3_100);
  assert.equal(api.session.activeDeviceId, 'desktop');
});

test('a mature playback stream reconnects quickly after a clean planned EOF', async (t) => {
  const { audible, makePlayer } = browser(t);
  const realNow = performance.now.bind(performance);
  let elapsed = 0;
  setGlobal(t, 'performance', { now: () => realNow() + elapsed });
  const api = server(t, audible);
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length === 1 && api.activeStreams === 1, 'event stream started');
  elapsed = 60_000;
  api.closeEvents();
  await eventually(() => api.eventConnections === 2 && api.activeStreams === 1, 'normal rotation does not back off', 650);
});

test('rapid Play B then Next starts C on the owner while B is still in flight', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const b = { ...track, id: 21, streamUrl: fixtureUrl + '/audio/21' };
  const c = { ...track, id: 22, streamUrl: fixtureUrl + '/audio/22' };
  const queue = [track, b, c];
  let deliverB, finishB;
  const hold = (signal, assign) => new Promise(resolve => {
    assign(resolve);
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.trackId === b.id) return hold(signal, resolve => { deliverB = resolve; });
  }, (_path, body, signal) => {
    if (body.command?.trackId === b.id) return hold(signal, resolve => { finishB = resolve; });
  });
  const desktop = makePlayer('desktop', queue);
  desktop.play(track, queue);
  await eventually(() => desktop.getView().status === 'playing', 'A started');
  await setImmediate();
  desktop.play(b, queue);
  await eventually(() => deliverB && [...audible][0]?.src === b.streamUrl, 'B is playing with HTTP held');
  desktop.playNext();
  assert.equal([...audible][0]?.src, c.streamUrl, 'C loads on tap, not after the earlier request');
  assert.equal(api.session.trackId, track.id, 'ordering on the server is still unchanged');
  const [audio] = audible;
  audio.time = 1.5;
  deliverB();
  await eventually(() => finishB && api.session.trackId === b.id, 'B broadcast before its HTTP response');
  await setImmediate();
  assert.equal(desktop.getView().currentTrack?.id, c.id, 'an earlier committed result does not interrupt C');
  assert.equal(audio.currentTime, 1.5);
  desktop.seek(.25);
  assert.equal(audio.currentTime, 30, 'scrubbing the speculative C is also local');
  finishB();
  await eventually(() => api.session.trackId === c.id && api.session.position === 30, 'server confirmed C and its seek in order');
  assert.deepEqual(api.commands.map(command => command.type), ['play', 'play', 'next', 'seek']);
  assert.equal(audio.currentTime, 30, 'C confirmation does not rewind the audio');
  assert.equal(loadCalls.filter(url => url === c.streamUrl).length, 1);
});

test('five rapid local Next taps keep every command but never load intermediate confirmations', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const queue = [track, ...[41, 42, 43, 44, 45, 46].map(id => ({
    ...track, id, streamUrl: fixtureUrl + '/audio/' + id,
  }))];
  const final = queue[5];
  let releaseFirst, delayedSnapshot;
  const api = server(t, audible, undefined, (_path, body, signal) => {
    if (body.command?.type !== 'next' || delayedSnapshot) return;
    delayedSnapshot = api.status();
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const player = makePlayer('desktop', queue);
  player.play(track, queue);
  await eventually(() => player.getView().status === 'playing', 'A started');
  await setImmediate();

  player.playNext();
  await eventually(() => releaseFirst && [...audible][0]?.src === queue[1].streamUrl, 'first Next committed but HTTP still held');
  for (let i = 0; i < 4; i++) player.playNext();
  await eventually(() => [...audible][0]?.src === final.streamUrl, 'the latest local target loads before the held HTTP');
  assert.equal(api.session.trackId, queue[1].id);
  assert.deepEqual(loadCalls.filter(Boolean), [track.streamUrl, queue[1].streamUrl, final.streamUrl]);
  releaseFirst();
  await eventually(() => api.session.trackId === final.id && player.getView().status === 'playing', 'all five clicks confirmed');
  api.emit(delayedSnapshot);
  await setImmediate();
  assert.equal(api.commands.filter(command => command.type === 'next').length, 5);
  assert.equal(player.getView().currentTrack?.id, final.id);
  assert.deepEqual(loadCalls.filter(Boolean), [track.streamUrl, queue[1].streamUrl, final.streamUrl]);
});

test('shuffled Next burst skips a missing track and loads only the authoritative final source', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const queue = [track, ...[51, 52, 53, 54, 55].map(id => ({
    ...track, id, streamUrl: fixtureUrl + '/audio/' + id,
  }))];
  const shuffled = [queue[0], queue[3], queue[1], queue[4], queue[2], queue[5]];
  let releaseFirst, heldFinal;
  let nextCount = 0;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type !== 'next' || ++nextCount !== 1) return;
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  }, (_path, body, signal) => {
    if (body.command?.type !== 'next' || nextCount !== 3) return;
    return new Promise(resolve => {
      heldFinal = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const player = makePlayer('desktop', queue);
  player.play(track, queue);
  await eventually(() => player.getView().status === 'playing', 'A started');
  api.setShuffleOrder(shuffled.map(item => item.id));
  player.toggleShuffle();
  await eventually(() => player.getView().shuffle, 'server shuffle selected');
  await setImmediate();

  api.removeTrack(shuffled[2].id);
  player.playNext();
  await eventually(() => releaseFirst && audible.size === 1, 'server-supplied first shuffle successor');
  player.playNext();
  player.playNext();
  assert.equal(audible.size, 0, 'superseded audio is stopped while the shuffle target is unknown');
  assert.equal(player.getView().status, 'loading');
  releaseFirst();
  const final = shuffled[4];
  await eventually(() => heldFinal && [...audible][0]?.src === final.streamUrl, 'final shuffled target loaded from SSE');
  heldFinal();
  await eventually(() => player.getView().status === 'playing', 'final native source settled');
  assert.deepEqual(loadCalls.filter(Boolean), [track.streamUrl, shuffled[1].streamUrl, final.streamUrl]);
  assert.equal(api.commands.filter(command => command.type === 'next').length, 3);
});

test('manual Next wraps with repeat off and does not reload the same source in a one-track queue', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const api = server(t, audible);
  const b = { ...track, id: 61, streamUrl: fixtureUrl + '/audio/61' };
  const player = makePlayer('desktop', [track, b]);
  player.play(b, [track, b]);
  await eventually(() => player.getView().status === 'playing', 'last item started');
  await setImmediate();
  player.playNext();
  await eventually(() => api.session.trackId === track.id, 'manual Next wraps even with repeat disabled');
  await setImmediate();

  const single = { ...track, id: 62, streamUrl: fixtureUrl + '/audio/62' };
  player.rememberCatalog([single]);
  player.play(single, [single]);
  await eventually(() => api.session.trackId === single.id && [...audible][0]?.src === single.streamUrl, 'one-item queue active');
  await setImmediate();
  const [audio] = audible;
  audio.time = 17;
  player.playNext();
  assert.equal(audio.currentTime, 0, 'same source restarts without waiting');
  player.playNext();
  player.playNext();
  await eventually(() => api.commands.filter(command => command.type === 'next').length === 4, 'all taps reached server');
  await setImmediate();
  assert.equal(loadCalls.filter(url => url === single.streamUrl).length, 1, 'the same URL stays loaded');
  assert.equal(audible.size, 1);
});

test('a superseded source ending during a manual Next burst does not skip an extra track', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const queue = [track, ...[63, 64, 65].map(id => ({ ...track, id, streamUrl: fixtureUrl + '/audio/' + id }))];
  let releaseFirst;
  let once = false;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type !== 'next' || once) return;
    once = true;
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const player = makePlayer('desktop', queue);
  player.play(track, queue);
  await eventually(() => player.getView().status === 'playing', 'A started');
  await setImmediate();

  player.playNext();
  await eventually(() => releaseFirst && [...audible][0]?.src === queue[1].streamUrl, 'B speculative');
  const [audio] = audible;
  audio.time = 120;
  audio.paused = audio.ended = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('ended'));
  player.playNext();
  releaseFirst();
  await eventually(() => api.session.trackId === queue[2].id && player.getView().status === 'playing', 'two manual taps reach C');
  await setImmediate();
  assert.deepEqual(api.commands.map(command => command.type), ['play', 'next', 'next']);
  assert.deepEqual(loadCalls.filter(Boolean), queue.slice(0, 3).map(item => item.streamUrl));
});

test('a late command response after commit does not cause a relative Next to be replayed', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const queue = [track, ...[67, 68, 69, 70].map(id => ({ ...track, id, streamUrl: fixtureUrl + '/audio/' + id }))];
  let failFirst; let once = false;
  const api = server(t, audible, undefined, (_path, body, signal) => {
    if (body.command?.type !== 'next' || once) return;
    once = true;
    return new Promise(resolve => {
      failFirst = () => resolve(Response.json({}, { status: 503 }));
      signal.addEventListener('abort', failFirst, { once: true });
    });
  });
  const player = makePlayer('desktop', queue);
  player.play(track, queue);
  await eventually(() => player.getView().status === 'playing', 'A started');
  await setImmediate();
  player.playNext();
  await eventually(() => failFirst && api.session.trackId === queue[1].id, 'B already committed');
  player.playNext();
  player.playNext();
  await eventually(() => [...audible][0]?.src === queue[3].streamUrl, 'last known target is local');
  failFirst();
  await eventually(() => api.session.trackId === queue[3].id && player.getView().status === 'playing', 'accepted once per tap');
  await setImmediate();
  assert.equal(api.commands.filter(command => command.type === 'next').length, 3);
  assert.deepEqual(loadCalls.filter(Boolean), [track.streamUrl, queue[1].streamUrl, queue[3].streamUrl]);
});

test('queued local Next taps cannot change playback after a handoff', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const queue = [track, ...[71, 72, 73].map(id => ({ ...track, id, streamUrl: fixtureUrl + '/audio/' + id }))];
  let releaseFirst; let once = false;
  const api = server(t, audible, undefined, (_path, body, signal) => {
    if (body.command?.type !== 'next' || once) return;
    once = true;
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const desktop = makePlayer('desktop', queue);
  const phone = makePlayer('phone', queue);
  desktop.play(track, queue);
  await eventually(() => desktop.getView().status === 'playing' && phone.getView().status === 'playing', 'desktop is the single output');
  await setImmediate();
  desktop.playNext();
  await eventually(() => releaseFirst && api.session.trackId === queue[1].id, 'first Next in flight');
  desktop.playNext();
  desktop.playNext();
  phone.takeOver();
  await eventually(() => phone.getView().mode === 'active' && phone.getView().status === 'playing', 'output and permission handed off');
  releaseFirst();
  await setImmediate();
  assert.equal(desktop.getView().mode, 'remote');
  assert.equal(api.commands.filter(command => command.type === 'next').length, 1);
  assert.equal(api.session.trackId, queue[1].id);
  assert.equal(audible.size, 1);
  assert.equal(loadCalls.includes(queue[3].streamUrl), false, 'scheduled old-owner preview cannot run after its fence');
});

test('a scrub and Media Session Pause follow the latest deferred Next, not the old source', async (t) => {
  const { audible, makePlayer } = browser(t);
  const handlers = new Map();
  setGlobal(t, 'navigator', { mediaSession: {
    setActionHandler(action, handler) { handlers.set(action, handler); },
    setPositionState: noop, playbackState: 'none',
  } });
  const queue = [track, ...[74, 75, 76].map(id => ({ ...track, id, streamUrl: fixtureUrl + '/audio/' + id }))];
  let releaseFirst;
  let once = false;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type !== 'next' || once) return;
    once = true;
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const player = makePlayer('desktop', queue);
  player.play(track, queue);
  await eventually(() => player.getView().status === 'playing', 'A started');
  await setImmediate();

  player.playNext();
  await eventually(() => releaseFirst && [...audible][0]?.src === queue[1].streamUrl, 'B is playing but not yet confirmed');
  const [audio] = audible;
  audio.time = 5;
  player.playNext();
  player.seek(.25);
  handlers.get('pause')();
  assert.equal(audio.currentTime, 5, 'the old source was not scrubbed');
  assert.equal(audible.size, 0, 'media pause acts before the queue drains');
  releaseFirst();
  await eventually(() => api.session.trackId === queue[2].id && api.session.position === 30 && !api.session.playing,
    'C receives its seek and pause in order');
  await setImmediate();
  assert.equal(audio.src, queue[2].streamUrl);
  assert.equal(audio.currentTime, 30, 'local C receives the same seek as the server');
  assert.equal(player.getView().status, 'paused');
  assert.deepEqual(api.commands.map(command => command.type), ['play', 'next', 'next', 'seek', 'pause']);
});

test('409 and expired auth do not replay a held Next burst', async (t) => {
  const { audible, makePlayer } = browser(t);
  const queue = [track, ...[77, 78, 79, 80].map(id => ({ ...track, id, streamUrl: fixtureUrl + '/audio/' + id }))];
  let releaseFirst;
  let count = 0;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type !== 'next') return;
    count++;
    if (count === 2) return Response.json({ snapshot: api.status() }, { status: 409 });
    if (count === 3) return Response.json({}, { status: 401 });
    if (count !== 1) return;
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const player = makePlayer('desktop', queue);
  player.play(track, queue);
  await eventually(() => player.getView().status === 'playing', 'A started');
  await setImmediate();
  player.playNext();
  await eventually(() => releaseFirst, 'first Next sent');
  player.playNext();
  player.playNext();
  player.playNext();
  releaseFirst();
  await eventually(() => count === 3 && audible.size === 0, '401 stops output and stops the rest of the queue');
  await setImmediate();
  assert.equal(api.session.trackId, queue[1].id);
  assert.equal(count, 3, 'neither the conflict nor the final queued tap is replayed after authorization fails');
});

test('rapid Next supersedes a slow lookup before any intermediate file can start loading', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  const rows = new Map([81, 82, 83].map(id => [id, { ...track, id, streamUrl: fixtureUrl + '/audio/' + id }]));
  let releaseFirst, firstLookup; let once = false;
  const singles = [];
  const api = server(t, audible, undefined, (_path, body, signal) => {
    if (body.command?.type !== 'next' || once) return;
    once = true;
    return new Promise(resolve => {
      releaseFirst = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const request = globalThis.fetch;
  setGlobal(t, 'fetch', (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/tracks/by-ids') return request(input, init);
    const ids = url.searchParams.get('ids').split(',').map(Number);
    const result = () => Response.json(ids.map(id => rows.get(id)));
    if (ids.length === 1) singles.push(ids[0]);
    if (ids.length > 1 || ids[0] === 81) return new Promise(resolve => {
      if (ids.length === 1) firstLookup = init.signal;
      init.signal.addEventListener('abort', () => resolve(result()), { once: true });
    });
    return Promise.resolve(result());
  });
  const player = makePlayer('desktop');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'A started');
  await setImmediate();
  api.session.queue = [track.id, ...rows.keys()];
  api.session.version++;
  api.emit();
  await setImmediate();
  player.playNext();
  await eventually(() => releaseFirst && firstLookup, 'B committed but its metadata and HTTP are both held');
  player.playNext();
  player.playNext();
  assert.equal(firstLookup.aborted, true, 'obsolete foreground lookup was canceled');
  releaseFirst();
  await eventually(() => api.session.trackId === 83 && [...audible][0]?.src === rows.get(83).streamUrl,
    'latest confirmed track loaded');
  assert.deepEqual(singles, [81, 83]);
  assert.deepEqual(loadCalls.filter(Boolean), [track.streamUrl, rows.get(83).streamUrl]);
});

test('direct third selection does not wait behind a response already committed over SSE', async (t) => {
  const { audible, makePlayer } = browser(t);
  const b = { ...track, id: 23, streamUrl: fixtureUrl + '/audio/23' };
  const c = { ...track, id: 24, streamUrl: fixtureUrl + '/audio/24' };
  const queue = [track, b, c];
  let finishB;
  const api = server(t, audible, undefined, (_path, body, signal) => {
    if (body.command?.trackId === b.id) return new Promise(resolve => {
      finishB = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const desktop = makePlayer('desktop', queue);
  desktop.play(track, queue);
  await eventually(() => desktop.getView().status === 'playing', 'A started');
  await setImmediate();
  desktop.play(b, queue);
  await eventually(() => finishB && api.session.trackId === b.id, 'B accepted but HTTP pending');
  await setImmediate();
  desktop.play(c, queue);
  assert.equal([...audible][0]?.src, c.streamUrl);
  assert.equal(api.session.trackId, b.id);
  finishB();
  await eventually(() => api.session.trackId === c.id && [...audible][0]?.src === c.streamUrl, 'C confirmed');
});

test('failed ancestor selection drops the speculative Next and follows the authoritative queue', async (t) => {
  const { audible, makePlayer } = browser(t);
  const b = { ...track, id: 25, streamUrl: fixtureUrl + '/audio/25' };
  const c = { ...track, id: 26, streamUrl: fixtureUrl + '/audio/26' };
  const queue = [track, b, c];
  let rejectB;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.trackId === b.id) return new Promise(resolve => {
      rejectB = () => resolve(Response.json({}, { status: 503 }));
      signal.addEventListener('abort', rejectB, { once: true });
    });
  });
  const desktop = makePlayer('desktop', queue);
  desktop.play(track, queue);
  await eventually(() => desktop.getView().status === 'playing', 'A started');
  await setImmediate();
  desktop.play(b, queue);
  await eventually(() => rejectB, 'B request waiting');
  desktop.playNext();
  assert.equal([...audible][0]?.src, c.streamUrl, 'local C is speculative');
  rejectB();
  await eventually(() => api.session.trackId === b.id && [...audible][0]?.src === b.streamUrl,
    'server Next applies once from confirmed A, not from rejected B');
  assert.equal(audible.size, 1);
  assert.equal(desktop.getView().currentTrack?.id, b.id);
});

test('natural Next starts loading and playing a known but uncached track without waiting for the server', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  let releaseEnd;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type === 'ended') return new Promise(resolve => {
      releaseEnd = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const next = { ...track, id: 21, streamUrl: fixtureUrl + '/audio/21' };
  const player = makePlayer('desktop', [track, next]);
  player.play(track, [track, next]);
  await eventually(() => player.getView().status === 'playing', 'active output started');
  await setImmediate();
  assert.equal(loadCalls.includes(next.streamUrl), false, 'next audio has not been preloaded');
  const [audio] = audible;
  audio.time = 120;
  audio.paused = audio.ended = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('ended'));
  assert.equal(audio.src, next.streamUrl, 'media fetch starts in the ended callback');
  await eventually(() => releaseEnd && audible.has(audio), 'next output before the command is processed');
  assert.equal(api.session.trackId, track.id);
  audio.time = 2;
  releaseEnd();
  await eventually(() => api.session.trackId === next.id, 'server confirmed next track');
  assert.equal(audio.currentTime, 2, 'confirmation does not rewind the new media');
  assert.equal(loadCalls.filter(url => url === next.streamUrl).length, 1);
});

test('a heartbeat received five seconds after it was sampled does not rewind audible playback', async (t) => {
  const { host, audible, seekCalls, loadCalls, pauseCalls, playCalls, makePlayer } = browser(t);
  let now = 0;
  setGlobal(t, 'performance', { now: () => now });
  let held;
  let delayHeartbeat = false;
  let sentReport;
  const api = server(t, audible, undefined, (path, body) => {
    if (path === '/playback/heartbeat' && delayHeartbeat) {
      sentReport = body.report;
      return new Promise((resolve) => { held = resolve; });
    }
  });
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'playing');
  await setImmediate();
  const [audio] = audible;
  const view = player.getView();
  let viewUpdates = 0;
  let progressUpdates = 0;
  player.subscribe(() => viewUpdates++);
  player.progress.subscribe(() => progressUpdates++);
  const initialLoads = loadCalls.length;
  seekCalls.length = 0;
  audio.time = 60;
  api.session.position = 60;
  delayHeartbeat = true;
  host.dispatchEvent(new Event('online'));
  await eventually(() => held, 'heartbeat sampled');
  assert.equal(sentReport.position, 60);
  assert.ok(Number.isSafeInteger(sentReport.sampledAtServerTime));
  assert.ok(Math.abs(sentReport.sampledAtServerTime - api.status().serverTime) < 500,
    'position carries its capture instant on the server clock, not the response time');
  now += 5_000;
  audio.time = 65;
  audio.dispatchEvent(new Event('timeupdate'));
  held();
  await setImmediate();
  assert.equal(audio.currentTime, 65);
  assert.deepEqual(seekCalls, []);
  assert.equal(playCalls.length, 1);
  assert.deepEqual(pauseCalls, []);
  assert.equal(loadCalls.length, initialLoads);
  assert.equal(player.getView(), view);
  assert.equal(viewUpdates, 0);
  assert.equal(progressUpdates, 1);
  assert.equal(player.progress.get(), 65 / 120);
});

test('stale SSE, settings and roster changes preserve the local position, while remote Seek moves it', async (t) => {
  const { audible, seekCalls, playCalls, makePlayer } = browser(t);
  const api = server(t, audible);
  const player = makePlayer('desktop');
  const phone = makePlayer('phone');
  await eventually(() => player.getView().devices.length === 2, 'devices registered');
  player.play(track);
  await eventually(() => phone.getView().status === 'playing' && audible.size === 1, 'playing');
  const [audio] = audible;
  const stale = api.status();
  seekCalls.length = 0;
  audio.time = 65;
  api.session.position = 64.5;
  phone.toggleShuffle();
  await eventually(() => player.getView().shuffle, 'shuffle synchronized');
  phone.cycleRepeat();
  await eventually(() => player.getView().repeat === 'all', 'repeat synchronized');
  const roster = makePlayer('tablet');
  await eventually(() => roster.getView().devices.length === 3 && player.getView().devices.length === 3, 'roster synchronized');
  api.emit(stale);
  await setImmediate();
  assert.equal(audio.currentTime, 65);
  assert.deepEqual(seekCalls, []);
  assert.equal(playCalls.length, 1);

  phone.seek(35 / 120);
  await eventually(() => seekCalls.length > 0, 'remote seek applied');
  assert.ok(Math.abs(audio.currentTime - 35) < 0.1);
  assert.equal(audible.size, 1);
  seekCalls.length = 0;
  audio.time = 40;
  phone.play(track);
  await eventually(() => player.getView().status === 'paused', 'remote pause applied');
  assert.equal(audible.size, 0);
  assert.equal(audio.currentTime, 40);
  phone.play(track);
  await eventually(() => player.getView().status === 'playing', 'remote resume applied');
  assert.equal(audio.currentTime, 40);
  assert.deepEqual(seekCalls, []);
});

test('seeking still works against a server that does not return a timeline revision', async (t) => {
  const { audible, seekCalls, makePlayer } = browser(t);
  server(t, audible, undefined, undefined, true);
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'playing');
  seekCalls.length = 0;
  player.seek(0.5);
  assert.deepEqual(seekCalls, []);
  await eventually(() => seekCalls.length === 1, 'legacy server seek applied');
  assert.ok(Math.abs(seekCalls[0] - 60) < 0.1);
});

test('leased Play and Pause act synchronously, roll back failed requests, and honor a confirmed remote pause', async (t) => {
  const { audible, pauseCalls, playCalls, makePlayer } = browser(t);
  let gate;
  const api = server(t, audible, (_path, _signal, body) => {
    if (gate && body.command?.type === gate.type) return new Promise(resolve => { gate.release = resolve; });
  });
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'playing');
  await setImmediate();

  gate = { type: 'pause' };
  player.play(track);
  assert.equal(player.getView().status, 'paused');
  assert.equal(audible.size, 0);
  assert.equal(pauseCalls.length, 1);
  await eventually(() => gate.release, 'pause is in flight');
  assert.equal(api.session.playing, true);
  api.emit();
  await setImmediate();
  assert.equal(audible.size, 0, 'an unconfirmed heartbeat does not undo the local pause');
  gate.release(Response.json({}, { status: 503 }));
  await eventually(() => player.getView().notice && audible.size === 1, 'failed pause rolls back');
  gate = null;

  player.play(track);
  await eventually(() => !api.session.playing && !player.getView().notice, 'second pause is confirmed');
  gate = { type: 'play' };
  player.play(track);
  assert.equal(audible.size, 1);
  assert.equal(playCalls.length, 3);
  await eventually(() => gate.release, 'resume is in flight');
  assert.equal(api.session.playing, false);
  gate.release(Response.json({}, { status: 503 }));
  await eventually(() => player.getView().notice && audible.size === 0, 'failed resume rolls back');
  await eventually(() => player.getView().connection === 'online', 'connection recovered');

  gate = { type: 'play' };
  player.play(track);
  assert.equal(audible.size, 1);
  await eventually(() => gate.release, 'another resume is in flight');
  api.session.version++;
  api.emit();
  await eventually(() => audible.size === 0, 'newer server pause stops optimistic audio');
  gate.release();
  await setImmediate();
  assert.equal(api.session.playing, false);
  assert.equal(audible.size, 0);
});

test('a late pause acknowledgement does not interrupt a newer local resume', async (t) => {
  const { audible, pauseCalls, playCalls, makePlayer } = browser(t);
  let acceptPause;
  let finishPause;
  const api = server(t, audible, (_path, signal, body) => {
    if (body.command?.type === 'pause') return new Promise(resolve => {
      acceptPause = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  }, (_path, body, signal) => {
    if (body.command?.type === 'pause') return new Promise(resolve => {
      finishPause = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  });
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'playing');
  player.play(track);
  await eventually(() => acceptPause, 'pause in flight');
  player.play(track);
  assert.equal(audible.size, 1, 'resume takes effect at the tap');
  acceptPause();
  await eventually(() => finishPause && !api.session.playing, 'pause published over SSE');
  await setImmediate();
  assert.equal(audible.size, 1, 'the earlier pause does not mute the device');
  finishPause();
  await eventually(() => api.session.playing, 'latest command acknowledged');
  await setImmediate();
  assert.equal(player.getView().status, 'playing');
  assert.equal(pauseCalls.length, 1);
  assert.equal(playCalls.length, 2);
});

test('Media Session resumes an interrupted output and synchronizes its seek and pause', async (t) => {
  const { audible, makePlayer } = browser(t);
  const handlers = new Map();
  setGlobal(t, 'navigator', {
    mediaSession: { setActionHandler: (action, handler) => handlers.set(action, handler) },
  });
  const api = server(t, audible);
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'playing');
  const [audio] = audible;
  audio.pause();
  assert.equal(api.session.playing, true);
  assert.equal(audible.size, 0);
  handlers.get('play')({ action: 'play' });
  assert.equal(audible.size, 1);
  handlers.get('seekto')({ action: 'seekto', seekTime: 37 });
  assert.equal(audio.currentTime, 37);
  handlers.get('pause')({ action: 'pause' });
  assert.equal(audible.size, 0);
  await eventually(() => !api.session.playing, 'Media Session pause synchronized');
  assert.deepEqual(api.commands.slice(1).map(command => command.type), ['seek', 'pause']);
  assert.equal(api.session.position, 37);
});

test('local scrubbing sends the final seek and its delayed acknowledgement cannot rewind it', async (t) => {
  const { audible, seekCalls, makePlayer } = browser(t);
  let release;
  const api = server(t, audible, undefined, (_path, body) => {
    if (body.command?.type === 'seek') return new Promise(resolve => { release = resolve; });
  });
  const player = makePlayer('desktop');
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track);
  await eventually(() => player.getView().status === 'playing', 'playing');
  const [audio] = audible;
  seekCalls.length = 0;
  player.seek(0.25);
  player.seek(0.5);
  player.seek(0.75);
  assert.equal(audio.currentTime, 90);
  assert.deepEqual(seekCalls, [30, 60, 90]);
  await eventually(() => release, 'seek received by the server');
  await setImmediate();
  assert.deepEqual(api.commands.filter(command => command.type === 'seek').map(command => command.position), [90]);
  audio.time = 95;
  release(Response.json({}, { status: 503 }));
  await setImmediate();
  assert.equal(audio.currentTime, 95, 'SSE already confirmed this seek before the HTTP error');
  assert.deepEqual(seekCalls, [30, 60, 90]);
  assert.equal(player.getView().notice, null);
});

test('a seek flushed before Next stays in order when another scrub is still pending', async (t) => {
  const { audible, makePlayer } = browser(t);
  let release;
  const api = server(t, audible, (_path, _signal, body) => {
    if (body.command?.type === 'setRepeat') return new Promise(resolve => { release = resolve; });
  });
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const player = makePlayer('desktop', [track, second]);
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track, [track, second]);
  await eventually(() => player.getView().status === 'playing', 'playing');
  player.cycleRepeat();
  await eventually(() => release, 'a command is already in flight');

  player.seek(0.25);
  player.playNext();
  player.seek(0.5);
  release();
  await eventually(() => player.getView().currentTrack?.id === second.id, 'Next executed in order');
  await setTimeout(140);
  assert.deepEqual(api.commands.slice(1).map(command => command.type), ['setRepeat', 'seek', 'next']);
  assert.equal(api.commands[2].position, 30);
});

test('a phone changes the track on the leased desktop without opening another audio output', async (t) => {
  const { audible, playCalls, loadCalls, makePlayer } = browser(t);
  const api = server(t, audible);
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const desktop = makePlayer('desktop', [track, second]);
  const phone = makePlayer('phone', [track, second]);
  await eventually(() => phone.getView().devices.length === 2, 'both devices registered');
  desktop.play(track, [track, second]);
  await eventually(() => phone.getView().status === 'playing' && audible.size === 1, 'playing on desktop');
  const [engine] = audible;
  api.setProjectedExtra(1.2);
  phone.playNext();
  await eventually(() => desktop.getView().currentTrack?.id === second.id && engine.src === second.streamUrl, 'desktop advanced');
  assert.equal(api.session.activeDeviceId, 'desktop');
  assert.equal(phone.getView().mode, 'remote');
  assert.equal(audible.size, 1);
  assert.equal(audible.has(engine), true);
  assert.equal(engine.currentTime, 0, 'the new track starts at its anchor, before any projected time');
  assert.deepEqual(playCalls, [track.streamUrl, second.streamUrl]);
  assert.deepEqual(loadCalls, [track.streamUrl, second.streamUrl]);
});

test('local Next starts at zero before a slow command and restores the previous track if rejected', async (t) => {
  const { audible, loadCalls, seekCalls, makePlayer } = browser(t);
  let release;
  const api = server(t, audible, (_path, _signal, body) => {
    if (body.command?.type === 'next') return new Promise(resolve => { release = resolve; });
  });
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const player = makePlayer('desktop', [track, second]);
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track, [track, second]);
  await eventually(() => player.getView().status === 'playing', 'playing');
  await setImmediate();
  const [audio] = audible;
  audio.time = 18;
  api.setProjectedExtra(1.2);
  player.playNext();
  assert.equal(audio.src, second.streamUrl, 'the current output reacts before the network');
  assert.equal(audio.currentTime, 0);
  assert.equal(api.session.trackId, track.id);
  await eventually(() => release, 'Next in flight');
  api.emit();
  await setImmediate();
  assert.equal(audio.src, second.streamUrl, 'heartbeat or SSE for the old version does not interrupt the preview');
  release(Response.json({}, { status: 503 }));
  await eventually(() => player.getView().notice && audio.src === track.streamUrl, 'rejected Next restores the old track');
  assert.equal(audio.currentTime, 18);
  await setImmediate();

  release = undefined;
  seekCalls.length = 0;
  player.playNext();
  await eventually(() => release && audio.src === second.streamUrl, 'another Next is in flight');
  audio.time = 4;
  player.play(second);
  assert.equal(audible.size, 0, 'Pause also acts immediately while Next is pending');
  release();
  await eventually(() => api.session.trackId === second.id && !api.session.playing, 'Next and Pause were confirmed in order');
  await setImmediate();
  assert.equal(audio.currentTime, 4);
  assert.deepEqual(seekCalls, []);
  assert.deepEqual(loadCalls, [track.streamUrl, second.streamUrl, track.streamUrl, second.streamUrl]);
});

test('the receiving output opens its confirmation while the outgoing acknowledgement is in flight', async (t) => {
  const { audible, loadCalls, playCalls, makePlayer } = browser(t);
  let acknowledge;
  const api = server(t, audible, (path) => {
    if (path === '/playback/ack') return new Promise(resolve => { acknowledge = resolve; });
  });
  const desktop = makePlayer('desktop');
  const phone = makePlayer('phone');
  await eventually(() => desktop.getView().devices.length === 2, 'two devices registered');
  desktop.play(track);
  await eventually(() => desktop.getView().status === 'playing', 'desktop playing');
  const [audio] = audible;
  audio.time = 23;
  api.session.position = 18;
  api.setProjectedExtra(1.2);
  phone.takeOver();
  await eventually(() => acknowledge && api.waitingHandoffs === 1, 'receiver heartbeat is waiting before acknowledgement');
  assert.equal(audible.size, 0);
  assert.equal(api.session.activeDeviceId, 'desktop');
  assert.equal(loadCalls.filter(url => url === track.streamUrl).length, 2, 'receiver buffers during acknowledgement');
  assert.equal(playCalls.length, 1, 'only the outgoing device has attempted playback');
  acknowledge();
  await eventually(() => phone.getView().mode === 'active' && audible.size === 1, 'receiver gets the lease');
  const [receivingAudio] = audible;
  assert.equal(receivingAudio.currentTime, 23);
  assert.equal(loadCalls.filter(url => url === track.streamUrl).length, 2, 'grant reuses the buffered audio');
  assert.equal(audible.has(audio), false);
});

test('a local seek after a natural track transition does not inherit the old ended state', async (t) => {
  const { audible, seekCalls, makePlayer } = browser(t);
  const api = server(t, audible);
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const player = makePlayer('desktop', [track, second]);
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track, [track, second]);
  await eventually(() => player.getView().status === 'playing', 'playing');
  const [audio] = audible;
  audio.paused = audio.ended = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('ended'));
  await eventually(() => player.getView().currentTrack?.id === second.id && audible.has(audio), 'next track playing');

  seekCalls.length = 0;
  player.seek(0.5);
  await eventually(() => api.session.position === 60, 'seek synchronized');
  await setImmediate();
  assert.deepEqual(seekCalls, [60]);
  assert.equal(player.getView().status, 'playing');
  assert.equal(audible.has(audio), true);
});

test('natural transition reuses the buffered track while the server confirms it', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  let releaseEnd;
  const api = server(t, audible, async (path, signal, body) => {
    if (body.command?.type === 'ended') await new Promise(resolve => {
      releaseEnd = resolve;
      signal.addEventListener('abort', resolve, { once: true });
    });
  });
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const player = makePlayer('desktop', [track, second]);
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track, [track, second]);
  await eventually(() => player.getView().status === 'playing', 'first track playing');
  const [audio] = audible;
  audio.time = 108;
  audio.bufferedUntil = 110;
  await setTimeout(300);
  assert.equal(loadCalls.includes(second.streamUrl), false, 'the current buffer has priority');
  audio.bufferedUntil = 120;
  await eventually(() => loadCalls.includes(second.streamUrl), 'next track preloaded');

  audio.paused = audio.ended = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('ended'));
  await eventually(() => releaseEnd && player.getView().status === 'playing', 'next track plays before the server responds');
  assert.equal(api.session.trackId, track.id);
  assert.equal([...audible][0].src, second.streamUrl);
  assert.equal(loadCalls.filter(url => url === second.streamUrl).length, 1, 'the prepared source is not loaded again');
  assert.equal(performance.getEntriesByName('playback:ended-to-playing').length, 1);
  releaseEnd();
  await eventually(() => api.session.trackId === second.id, 'server confirmed the transition');
  assert.equal(player.getView().currentTrack.id, second.id);
});

test('a blocked preloaded element falls back to the current audio element', async (t) => {
  const { audible, loadCalls, makePlayer, blockNextPlay } = browser(t);
  server(t, audible);
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const player = makePlayer('desktop', [track, second]);
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track, [track, second]);
  await eventually(() => player.getView().status === 'playing', 'first track playing');
  const [audio] = audible;
  audio.time = 110;
  audio.bufferedUntil = 120;
  await eventually(() => loadCalls.includes(second.streamUrl), 'next track preloaded');
  blockNextPlay();
  audio.paused = audio.ended = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('ended'));
  await eventually(() => audible.has(audio) && player.getView().status === 'playing', 'previous element can play again');
  assert.equal(audio.src, second.streamUrl);
  assert.equal(player.getView().needsGesture, false);
});

test('a rejected natural transition returns to the ended track without restarting it', async (t) => {
  const { audible, loadCalls, makePlayer } = browser(t);
  let rejectEnd;
  const api = server(t, audible, async (path, signal, body) => {
    if (body.command?.type === 'ended') return new Promise(resolve => {
      rejectEnd = () => resolve(Response.json({ error: 'Rejected' }, { status: 400 }));
      signal.addEventListener('abort', rejectEnd, { once: true });
    });
  });
  const second = { ...track, id: 9, streamUrl: `${fixtureUrl}/audio/9` };
  const player = makePlayer('desktop', [track, second]);
  await eventually(() => player.getView().devices.length, 'device registered');
  player.play(track, [track, second]);
  await eventually(() => player.getView().status === 'playing', 'first track playing');
  const [audio] = audible;
  audio.time = 110;
  audio.bufferedUntil = 120;
  await eventually(() => loadCalls.includes(second.streamUrl), 'next track preloaded');

  audio.time = 120;
  audio.paused = audio.ended = true;
  audible.delete(audio);
  audio.dispatchEvent(new Event('ended'));
  await eventually(() => rejectEnd && [...audible][0]?.src === second.streamUrl, 'next track playing locally');
  rejectEnd();
  await eventually(() => player.getView().notice && player.getView().currentTrack?.id === track.id, 'old track restored');
  assert.equal(audible.size, 0);
  assert.equal(player.getView().status, 'paused');
  assert.equal(api.session.trackId, track.id);
});

async function eventually(condition, label, timeout = 1_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await setTimeout(10);
  }
  assert.fail(label);
}

test('Play can wait for a Render response that takes more than six seconds', async (t) => {
  const { audible, loadCalls } = browser(t);
  const api = server(t, audible, async (path, signal) => {
    if (path === '/playback/command') await setTimeout(6_500, undefined, { signal });
  });
  const device = { deviceId: 'desktop', deviceKey: 'fixture-key' };
  const player = new PlaybackSession('fixture', device, 'Desktop', 'browser', 1, noop);
  player.rememberCatalog([track]);
  player.start();
  try {
    await eventually(() => player.getView().devices.length === 1, 'device registered');
    api.setProjectedExtra(1);
    player.play(track, [track]);
    assert.equal(player.getView().pendingPlayTrackId, track.id);
    await eventually(() => api.commands.length === 1, 'play request in flight');
    assert.deepEqual(loadCalls, [track.streamUrl], 'buffering starts while the request is in flight');
    assert.equal(audible.size, 0);
    await eventually(() => audible.size === 1, 'the delayed command granted playback', 9_000);
    assert.deepEqual(loadCalls, [track.streamUrl], 'Play reuses the same buffered source');
    assert.equal([...audible][0].currentTime, 0);
    await eventually(() => player.getView().pendingPlayTrackId === null, 'loading state cleared');
    assert.equal(api.session.activeDeviceId, device.deviceId);
    assert.equal(player.getView().notice, null);
  } finally {
    player.dispose(false);
  }
});

test('two playback controllers hand off one engine, recover within a lease, and fail silent at expiry', async (t) => {
  const { host, document, audible, playCalls, seekCalls, blockNextPlay } = browser(t);
  const realNow = performance.now.bind(performance);
  let elapsed = 0;
  setGlobal(t, 'performance', { now: () => realNow() + elapsed });
  const api = server(t, audible);
  const make = (deviceId) => {
    const controller = new PlaybackSession('fixture', { deviceId, deviceKey: `${deviceId}-key` }, deviceId, 'browser', 1, noop);
    controller.rememberCatalog([track]);
    controller.start();
    return controller;
  };
  const first = make('first');
  const second = make('second');
  try {
    await eventually(() => first.getView().devices.length === 2, 'both outputs registered');
    first.play(track, [track]);
    assert.equal(playCalls.length, 0, 'wait for server to grant audio');
    await eventually(() => first.getView().status === 'playing' && second.getView().status === 'playing', 'both controllers see playback');
    assert.equal(audible.size, 1);

    const stale = api.status();
    blockNextPlay();
    second.takeOver();
    await eventually(() => second.getView().needsGesture && !api.session.playing, 'second output requests a gesture');
    assert.equal(audible.size, 0);
    api.emit(stale);
    await setImmediate();
    assert.equal(first.getView().mode, 'remote');
    assert.equal(second.getView().mode, 'active');
    second.retryPlayback();
    assert.equal(audible.size, 1, 'gesture plays the authorized source synchronously');
    await eventually(() => api.session.playing, 'resume synchronized');
    const [audio] = audible;
    seekCalls.length = 0;
    audio.time = 45;

    api.setReachable(false);
    host.dispatchEvent(new Event('offline'));
    assert.equal(second.getView().connection, 'reconnecting');
    assert.equal(audible.size, 1, 'a short interruption keeps prior exclusive permission');
    api.setReachable(true);
    host.dispatchEvent(new Event('online'));
    await eventually(() => second.getView().connection === 'online', 'connection recovered');
    assert.equal(audible.size, 1);
    assert.equal(audio.currentTime, 45);
    assert.deepEqual(seekCalls, []);
    await eventually(() => api.activeStreams === 2, 'both SSE subscriptions recovered', 2_500);
    first.toggleShuffle();
    await eventually(() => second.getView().shuffle, 'remote controls still arrive after reconnecting');
    assert.equal(audio.currentTime, 45);
    assert.deepEqual(seekCalls, []);

    api.setReachable(false);
    host.dispatchEvent(new Event('offline'));
    elapsed = 31_000;
    audio.dispatchEvent(new Event('timeupdate'));
    assert.equal(audible.size, 0, 'media events enforce the lease even before a delayed timer fires');
    document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(audible.size, 0, 'silence past the last confirmed permit');
    assert.equal(second.getView().mode, 'remote');
  } finally {
    first.dispose(false);
    second.dispose(false);
  }
});
