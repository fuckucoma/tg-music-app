import type { DeviceCredentials } from '../../services/playback';

function hex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function newPlaybackId() {
  const uuid = crypto.getRandomValues(new Uint8Array(16));
  uuid[6] = (uuid[6] & 0x0f) | 0x40;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  const text = hex(uuid);
  return [text.slice(0, 8), text.slice(8, 12), text.slice(12, 16), text.slice(16, 20), text.slice(20)].join('-');
}

// A device is a live page connection, not a persistent browser identity.
export function createPlaybackIdentity(): DeviceCredentials {
  return { deviceId: newPlaybackId(), deviceKey: hex(crypto.getRandomValues(new Uint8Array(32))) };
}
