/**
 * views/admin/vault-crypto.js — Memory Vault `ENCv1:` client decryption (WDS 2026 v2).
 *
 * Exact parity with the server (src/memory.js encryptMessage/decryptMessage) and v1
 * (public/js/core.js) format:
 *
 *   ENCv1:<nonceHex 32>:<tagHex 32>:<cipherBase64>
 *   masterKey = HMAC-SHA256(key="waos-vault-salt-v1", data=secret)
 *   encKey    = HMAC-SHA256(masterKey, "waos-enc-key-v1")
 *   macKey    = HMAC-SHA256(masterKey, "waos-mac-key-v1")
 *   tag       = HMAC-SHA256(macKey, nonce || cipher)[0..16]
 *   keystream block i = HMAC-SHA256(encKey, nonce || uint32be(i))   (32-byte blocks, XOR)
 *
 * Pure JS SHA-256 / HMAC — works on plain-HTTP LAN origins where `crypto.subtle` is missing.
 * Zero dependencies, zero CDN. No password fallbacks are ever embedded here: a vault secret
 * only comes from the operator typing it, and it is never persisted (no Web Storage).
 */

const VAULT_PREFIX = 'ENCv1:';
export const VAULT_LOCKED_PLACEHOLDER = '[🔒 Protegido]';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

/** SHA-256 over a Uint8Array → 32-byte Uint8Array. */
export function sha256Bytes(msgBytes) {
  const len = msgBytes.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const padLen = (len + 9 + 63) & ~63;
  const buf = new Uint8Array(padLen);
  buf.set(msgBytes, 0);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, bitLenHi, false);
  dv.setUint32(padLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const v0 = w[i - 15];
      const s0 = ((v0 >>> 7) | (v0 << 25)) ^ ((v0 >>> 18) | (v0 << 14)) ^ (v0 >>> 3);
      const v1 = w[i - 2];
      const s1 = ((v1 >>> 17) | (v1 << 15)) ^ ((v1 >>> 19) | (v1 << 13)) ^ (v1 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e;
      e = (d + temp1) >>> 0;
      d = c; c = b; b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, h0, false); outDv.setUint32(4, h1, false);
  outDv.setUint32(8, h2, false); outDv.setUint32(12, h3, false);
  outDv.setUint32(16, h4, false); outDv.setUint32(20, h5, false);
  outDv.setUint32(24, h6, false); outDv.setUint32(28, h7, false);
  return out;
}

/** HMAC-SHA256(key, data) → 32-byte Uint8Array. */
export function hmacSha256Bytes(keyBytes, dataBytes) {
  const k = keyBytes.length > 64 ? sha256Bytes(keyBytes) : keyBytes;
  const ipad = new Uint8Array(64 + dataBytes.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    const kb = i < k.length ? k[i] : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  ipad.set(dataBytes, 64);
  const inner = sha256Bytes(ipad);
  opad.set(inner, 64);
  const out = sha256Bytes(opad);
  ipad.fill(0);
  opad.fill(0);
  return out;
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8');

const HEX32_RE = /^[0-9a-fA-F]{32}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length >>> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Derive { encKey, macKey } from a vault secret (exact server KDF). */
function deriveVaultKeys(secretStr) {
  const masterKey = hmacSha256Bytes(utf8Enc.encode('waos-vault-salt-v1'), utf8Enc.encode(String(secretStr)));
  const encKey = hmacSha256Bytes(masterKey, utf8Enc.encode('waos-enc-key-v1'));
  const macKey = hmacSha256Bytes(masterKey, utf8Enc.encode('waos-mac-key-v1'));
  masterKey.fill(0);
  return { encKey, macKey };
}

/**
 * Parse an ENCv1 string into { nonce, tag, cipherBytes } or null when malformed.
 * Never throws.
 */
function parseEnvelope(str) {
  try {
    const parts = str.split(':');
    if (parts.length < 4) return null;
    const nonceHex = parts[1];
    const tagHex = parts[2];
    const cipherB64 = parts.slice(3).join(':');
    if (!HEX32_RE.test(nonceHex) || !HEX32_RE.test(tagHex)) return null;
    if (!cipherB64 || !B64_RE.test(cipherB64)) return null;
    const cipherBytes = base64ToBytes(cipherB64);
    if (cipherBytes.length === 0) return null;
    return { nonce: hexToBytes(nonceHex), tag: hexToBytes(tagHex), cipherBytes };
  } catch (_) {
    return null;
  }
}

/** Authenticate + decrypt with derived keys. Returns plaintext or null (bad tag). */
function openEnvelope(env, keys) {
  const { nonce, tag, cipherBytes } = env;
  const macInput = new Uint8Array(16 + cipherBytes.length);
  macInput.set(nonce, 0);
  macInput.set(cipherBytes, 16);
  const expectedTag = hmacSha256Bytes(keys.macKey, macInput).subarray(0, 16);

  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= tag[i] ^ expectedTag[i];
  if (diff !== 0) return null;

  const plainBytes = new Uint8Array(cipherBytes.length);
  const blockInput = new Uint8Array(20);
  blockInput.set(nonce, 0);
  const blockDv = new DataView(blockInput.buffer);
  let offset = 0;
  let counter = 0;
  while (offset < cipherBytes.length) {
    blockDv.setUint32(16, counter >>> 0, false);
    const stream = hmacSha256Bytes(keys.encKey, blockInput);
    const chunkLen = Math.min(32, cipherBytes.length - offset);
    for (let i = 0; i < chunkLen; i++) plainBytes[offset + i] = cipherBytes[offset + i] ^ stream[i];
    offset += chunkLen;
    counter++;
  }
  const text = utf8Dec.decode(plainBytes);
  plainBytes.fill(0);
  return text;
}

export function isEncryptedVaultMessage(text) {
  return typeof text === 'string' && text.startsWith(VAULT_PREFIX);
}

/**
 * decryptVaultMessage(cipherText, secret, strict)
 * - null/undefined → ''
 * - non-ENCv1 text → returned untouched
 * - malformed ENCv1 → strict ? null : raw string
 * - wrong secret / tampered → strict ? null : VAULT_LOCKED_PLACEHOLDER
 * Never throws. Only the provided secret is tried (no fallback candidates).
 */
export function decryptVaultMessage(cipherText, secret, strict = false) {
  if (cipherText === null || cipherText === undefined) return '';
  const str = String(cipherText);
  if (!str.startsWith(VAULT_PREFIX)) return str;
  try {
    const env = parseEnvelope(str);
    if (!env) return strict ? null : str;
    if (secret === null || secret === undefined || secret === '') {
      return strict ? null : VAULT_LOCKED_PLACEHOLDER;
    }
    const keys = deriveVaultKeys(secret);
    const plain = openEnvelope(env, keys);
    keys.encKey.fill(0);
    keys.macKey.fill(0);
    if (plain !== null) return plain;
    return strict ? null : VAULT_LOCKED_PLACEHOLDER;
  } catch (_) {
    return strict ? null : str;
  }
}

/**
 * createVaultSession() — in-memory unlock state for the Memory view.
 * Only derived keys are kept (never the password string) and they are zeroed on lock().
 *
 *   unlock(pw, sampleCipher?) → boolean   (when an ENCv1 sample is given it must authenticate)
 *   lock()                                (idempotent; fires onLock listeners)
 *   isUnlocked() → boolean
 *   decrypt(text) → string | null         (null for everything while locked — fail closed;
 *                                          null for malformed / wrong-key ENCv1 while unlocked)
 *   onLock(fn) → unsubscribe
 */
export function createVaultSession() {
  let keys = null;
  const lockListeners = new Set();

  function wipeKeys() {
    if (keys) {
      try { keys.encKey.fill(0); keys.macKey.fill(0); } catch (_) {}
    }
    keys = null;
  }

  return Object.freeze({
    unlock(pw, sampleCipher = null) {
      wipeKeys();
      if (typeof pw !== 'string' || pw.length === 0) return false;
      let candidate;
      try {
        candidate = deriveVaultKeys(pw);
      } catch (_) {
        return false;
      }
      if (isEncryptedVaultMessage(sampleCipher)) {
        const env = parseEnvelope(sampleCipher);
        const probe = env ? openEnvelope(env, candidate) : null;
        if (probe === null) {
          candidate.encKey.fill(0);
          candidate.macKey.fill(0);
          return false;
        }
      }
      keys = candidate;
      return true;
    },
    lock() {
      const was = keys !== null;
      wipeKeys();
      for (const fn of [...lockListeners]) {
        try { fn(was); } catch (_) {}
      }
    },
    isUnlocked() {
      return keys !== null;
    },
    decrypt(text) {
      if (!keys) return null;
      if (text === null || text === undefined) return '';
      const str = String(text);
      if (!str.startsWith(VAULT_PREFIX)) return str;
      try {
        const env = parseEnvelope(str);
        if (!env) return null;
        return openEnvelope(env, keys);
      } catch (_) {
        return null;
      }
    },
    onLock(fn) {
      if (typeof fn !== 'function') return () => {};
      lockListeners.add(fn);
      return () => lockListeners.delete(fn);
    }
  });
}
