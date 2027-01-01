/**
 * Microsoft Edge ReadAloud DRM / Sec-MS-GEC v2 token generator and clock skew tracker.
 * Matches rany2/edge-tts v7.3+ (src/edge_tts/drm.py & src/edge_tts/constants.py).
 */

export const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const EDGE_CHROMIUM_FULL_VERSION = '143.0.3650.75';
export const EDGE_CHROMIUM_MAJOR_VERSION = EDGE_CHROMIUM_FULL_VERSION.split('.')[0];
export const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
export const EDGE_WSS_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
export const EDGE_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 ` +
  `Edg/${EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0`;
export const EDGE_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
export const EDGE_ACCEPT_ENCODING = 'gzip, deflate, br, zstd';

const WIN_EPOCH_OFFSET_SEC = 11644473600n;
const TICKS_PER_SECOND = 10_000_000n;

// FIPS 180-4 SHA-256 initial hash values
const SHA256_INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

// Edge Sec-MS-GEC v2 customized state & pre-schedule constants
const SHA256_STATE = new Uint32Array([
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
]);

const SHA256_SCHEDULE = new Uint32Array([
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
]);

const SHA256_ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = new Uint32Array(SHA256_ROUND_CONSTANTS);
SHA256_BLOCK_CONSTANTS[14] = SHA256_ADJUSTMENT;

const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: ReadonlyArray<readonly [number, number]> = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];

const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

function rotr32(v: number, n: number): number {
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

function rol16(v: number): number {
  return ((v << 16) | (v >>> 16)) >>> 0;
}

function sigma0(v: number): number {
  return (rotr32(v, 7) ^ rotr32(v, 18) ^ (v >>> 3)) >>> 0;
}

function sigma1(v: number): number {
  return (rotr32(v, 17) ^ rotr32(v, 19) ^ (v >>> 10)) >>> 0;
}

function bigSigma0(v: number): number {
  return (rotr32(v, 2) ^ rotr32(v, 13) ^ rotr32(v, 22)) >>> 0;
}

function bigSigma1(v: number): number {
  return (rotr32(v, 6) ^ rotr32(v, 11) ^ rotr32(v, 25)) >>> 0;
}

function expandSha256Schedule(words: Uint32Array, firstWord = 16): void {
  for (let i = firstWord; i < 64; i += 1) {
    const s1 = sigma1(words[i - 2]);
    const s0 = sigma0(words[i - 15]);
    words[i] = (s1 + words[i - 7] + s0 + words[i - 16]) >>> 0;
  }
}

function sha256Rounds(state: Uint32Array, words: Uint32Array, firstRound = 0): Uint32Array {
  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;

  for (let i = firstRound; i < 64; i += 1) {
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t1 = (h + bigSigma1(e) + ch + constants[i] + words[i]) >>> 0;
    const t2 = (bigSigma0(a) + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return new Uint32Array([a, b, c, d, e, f, g, h]);
}

function sha256Init(data: Uint8Array): Uint32Array {
  const words = new Uint32Array(64);
  words[14] = ((data[0] << 16) | (data[1] << 8) | data[2]) >>> 0;
  words[15] = ((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0;

  for (let i = 16; i < 30; i += 1) {
    let value = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2]);
      value = (value + (i === 16 ? ((s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0) : s1)) >>> 0;
    }
    if (i - 7 >= 14) {
      value = (value + words[i - 7]) >>> 0;
    }
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15]);
      value = (value + (i === 29 ? ((s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0) : s0)) >>> 0;
    }
    words[i] = value >>> 0;
  }

  words[30] = (
    sigma1(words[28]) +
    words[23] +
    sigma0(words[15]) +
    words[14] +
    SHA256_ADJUSTMENT -
    SHA256_ROUND_CONSTANTS[14]
  ) >>> 0;

  expandSha256Schedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  const out = new Uint32Array(8);
  for (let i = 0; i < 8; i += 1) {
    out[i] = (SHA256_INITIAL[i] + working[i]) >>> 0;
  }
  return out;
}

function customSha256Digest(data: Uint8Array): Uint8Array {
  if (data.length < 7) {
    throw new Error('Token salt must contain at least seven bytes');
  }
  const totalLen = 57 + data.length;
  const remLen = data.length - 7;
  const padZeroCount = ((55 - totalLen) % 64 + 64) % 64;
  const padded = new Uint8Array(remLen + 1 + padZeroCount + 8);
  padded.set(data.subarray(7), 0);
  padded[remLen] = 0x80;

  const bitLen = BigInt(totalLen) * 8n;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setBigUint64(padded.length - 8, bitLen, false);

  let state = sha256Init(data.subarray(0, 7));
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      words[i] = view.getUint32(offset + i * 4, false);
    }
    expandSha256Schedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    for (let i = 0; i < 8; i += 1) {
      state[i] = (state[i] + working[i]) >>> 0;
    }
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, state[i], false);
  }
  return out;
}

function wordsLe4Even(data: Uint8Array): number[] {
  const padLen = (4 - (data.length % 4)) % 4;
  const padded = new Uint8Array(data.length + padLen);
  padded.set(data, 0);
  if (padded.length === 0) return [];
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const words: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(view.getUint32(i, true));
  }
  if (words.length % 2 !== 0) {
    words.push(0);
  }
  return words;
}

function cs64Digest(data: Uint8Array, digest: Uint8Array): [number, number] {
  const digestView = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const keyA = (digestView.getUint32(0, true) | 1) >>> 0;
  const keyB = (digestView.getUint32(4, true) | 1) >>> 0;
  const factorA = Math.imul(keyA, CS64_FACTOR) >>> 0;
  const factorB = Math.imul(keyB, CS64_FACTOR) >>> 0;

  const terms: number[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < CS64_COEFFICIENTS.length; i += 1) {
    const [coeff, off] = CS64_COEFFICIENTS[i];
    terms.push(Math.imul(coeff, i % 2 === 0 ? factorA : factorB) >>> 0);
    offsets.push(off >>> 0);
  }

  const prefixed = new Uint8Array(1 + data.length);
  prefixed[0] = 0;
  prefixed.set(data, 1);
  const words = wordsLe4Even(prefixed);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    let term = Math.imul(word, i % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(word), i % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (i === 0) {
      term = (term + Math.imul(CS64_ADJUSTMENT0, factorA)) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;

  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];

    let t = rol16((offsets[i] + x) >>> 0);
    let q = Math.imul(t, 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + (Math.imul(rol16(q), 0xc3efea97) + q)) >>> 0;

    t = rol16((offsets[i + 1] + y) >>> 0);
    q = Math.imul(t, 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;

    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0;
    t = Math.imul(rol16(t), 0x7c932b89) >>> 0;
    state = Math.imul(rol16(t), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }

  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

function bytesToUpperHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out.toUpperCase();
}

let clockSkewSeconds = 0;

export function getEdgeClockSkewSeconds(): number {
  return clockSkewSeconds;
}

export function resetEdgeClockSkewForTest(): void {
  clockSkewSeconds = 0;
}

export function getEdgeAdjustedUnixSeconds(): number {
  return Math.floor(Date.now() / 1000) + clockSkewSeconds;
}

/**
 * Parses an RFC 2616 HTTP Date header in UTC (locale-independent).
 */
export function parseRfc2616DateSeconds(dateHeader: string | string[] | undefined | null): number | null {
  const raw = Array.isArray(dateHeader) ? dateHeader[0] : dateHeader;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  return parsedMs / 1000;
}

/**
 * Adjusts global Edge clock skew from a server HTTP `Date` header (e.g. on 403 Forbidden).
 * Returns true when clock skew was successfully updated.
 */
export function adjustEdgeClockSkewFromDateHeader(
  dateHeader: string | string[] | undefined | null,
): boolean {
  const serverSec = parseRfc2616DateSeconds(dateHeader);
  if (serverSec === null) return false;
  const clientSec = getEdgeAdjustedUnixSeconds();
  const delta = Math.round(serverSec - clientSec);
  if (!Number.isFinite(delta)) return false;
  clockSkewSeconds += delta;
  return true;
}

let cachedBucketKey = '';
let cachedTokenValue = '';

/**
 * Generates a Sec-MS-GEC v2 token: "<16 uppercase hex CS64>-<64 uppercase hex SHA256>".
 */
export function generateEdgeSecMsGecV2(unixTimestampSeconds?: number): string {
  const rawSec =
    typeof unixTimestampSeconds === 'number' && Number.isFinite(unixTimestampSeconds)
      ? Math.floor(unixTimestampSeconds)
      : getEdgeAdjustedUnixSeconds();
  const winSeconds = BigInt(rawSec) + WIN_EPOCH_OFFSET_SEC;
  const roundedSeconds = winSeconds - (winSeconds % 300n);
  const ticks = roundedSeconds * TICKS_PER_SECOND;
  const inputStr = `${ticks.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`;

  if (inputStr === cachedBucketKey && cachedTokenValue) {
    return cachedTokenValue;
  }

  const inputBytes = new Uint8Array(inputStr.length);
  for (let i = 0; i < inputStr.length; i += 1) {
    inputBytes[i] = inputStr.charCodeAt(i) & 0x7f;
  }

  const shaDigest = customSha256Digest(inputBytes);
  const [csLow, csHigh] = cs64Digest(inputBytes, shaDigest);
  const csBytes = new Uint8Array(8);
  const csView = new DataView(csBytes.buffer);
  csView.setUint32(0, csLow, true);
  csView.setUint32(4, csHigh, true);

  const token = `${bytesToUpperHex(csBytes)}-${bytesToUpperHex(shaDigest)}`;
  cachedBucketKey = inputStr;
  cachedTokenValue = token;
  return token;
}

/**
 * Formats a UTC Date string matching rany2/edge-tts `date_to_string()` (RFC-style GMT).
 */
export function formatEdgeRequestTimestamp(date: Date = new Date()): string {
  return date.toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');
}
