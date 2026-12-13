/**
 * Post-Quantum Keyring & Pin Store (Home Node RAM keyring + KV persistence).
 *
 * Manages three pieces of Phase 1 PQ state (`docs/PQC_ARCHITECTURE.md`):
 *   1. **Local Home Node X-Wing keyring (RAM-only):** derived from the master
 *      seed on unlock (`gen` + previous `gen - 1` during rotation grace), wiped
 *      on lock/reset.
 *   2. **Peer PQ key cache & anti-downgrade pins (`kv_store` namespace `pqc:peer`):**
 *      once a peer's signed `com.dinakernel.crypto.encryptionKey` record is
 *      verified, we persist it and pin `pqPinned = true` (PQC-I6).
 *   3. **Paired-device PQ keys (`kv_store` namespace `pqc:device`):** stores
 *      each paired device/CLI's X-Wing public key + `keyId` + `pqPinned = true`,
 *      enabling `DPQ2` RPC responses and anti-downgrade enforcement on inbound RPC.
 */

import {
  DPQ2_SUITE_NAME_XWING_AES256GCM,
  MLDSA65_SUITE_NAME,
  type PqcEncryptionSuiteName,
  type PqcSigningSuiteName,
} from '@dina/protocol';

import { kvDelete, kvGet, kvList, kvSet } from '../kv/store';

import {
  decodeMlDsa65PublicKeyB64,
  decodeXWingPublicKeyB64,
  deriveMlDsa65Keypair,
  deriveXWingKeypair,
  type MlDsa65Keypair,
  type XWingKeypair,
} from './pqc';

const NS_PEER = 'pqc:peer';
const NS_DEVICE = 'pqc:device';
const NS_PEER_SIG = 'pqc:peer_sig';
const NS_DEVICE_SIG = 'pqc:device_sig';
const NS_SELF = 'pqc:self';
const KEY_SELF_GEN = 'xwing_gen';
const KEY_SELF_SIG_GEN = 'mldsa65_gen';

// ─── 1. Home Node Local X-Wing Keyring (RAM-only) ────────────────────────────

const nodeKeyring = new Map<number, XWingKeypair>();
let activeNodeKeyId: number | null = null;

/** Install a set of X-Wing keypairs into RAM (typically active `gen` + `gen - 1`). */
export function setNodeXWingKeyring(keys: readonly XWingKeypair[], activeKeyId?: number): void {
  clearNodeXWingKeyring();
  for (const kp of keys) {
    nodeKeyring.set(kp.keyId, kp);
  }
  if (activeKeyId !== undefined && nodeKeyring.has(activeKeyId)) {
    activeNodeKeyId = activeKeyId;
  } else if (keys[0] !== undefined) {
    activeNodeKeyId = keys[0].keyId;
  }
}

/**
 * Derive and load the Home Node's active X-Wing keypair (plus `activeGen - 1`
 * if `activeGen > 0` for rotation grace) directly from the 32-byte master seed.
 */
export async function initNodeXWingFromMasterSeed(
  masterSeed: Uint8Array,
  explicitGen?: number,
): Promise<XWingKeypair> {
  let gen = explicitGen;
  if (gen === undefined) {
    const stored = await kvGet(KEY_SELF_GEN, NS_SELF);
    const parsed = stored !== null ? Number.parseInt(stored, 10) : 0;
    gen = Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffff ? parsed : 0;
  }
  const active = deriveXWingKeypair(masterSeed, gen);
  const ring: XWingKeypair[] = [active];
  if (gen > 0) {
    ring.push(deriveXWingKeypair(masterSeed, gen - 1));
  }
  setNodeXWingKeyring(ring, gen);
  return active;
}

/** Increment active X-Wing generation, persist `xwing_gen`, keep previous key in RAM. */
export async function rotateNodeXWingKey(masterSeed: Uint8Array): Promise<XWingKeypair> {
  const prevGen = activeNodeKeyId ?? 0;
  const nextGen = prevGen + 1;
  if (nextGen > 0xffff) {
    throw new Error('pqc: X-Wing key generation exhausted (max 65535)');
  }
  await kvSet(KEY_SELF_GEN, String(nextGen), NS_SELF);
  return initNodeXWingFromMasterSeed(masterSeed, nextGen);
}

/** Return the active Home Node X-Wing keypair, or null if locked / uninitialized. */
export function getActiveNodeXWingKey(): XWingKeypair | null {
  if (activeNodeKeyId === null) return null;
  return nodeKeyring.get(activeNodeKeyId) ?? null;
}

/** Return the active Home Node X-Wing public key SHA-256 hex digest, or null. */
export function getActiveNodeXWingPubHashHex(): string | null {
  return getActiveNodeXWingKey()?.publicKeyHashHex ?? null;
}

/** Lookup a Home Node X-Wing keypair by `key_id` (supports active + previous grace key). */
export function getNodeXWingKeyById(keyId: number): XWingKeypair | null {
  return nodeKeyring.get(keyId) ?? null;
}

/** Lookup callback suitable for `sealDecryptV2` / `sealDecryptAuto`. */
export function hasNodeXWingKeyring(): boolean {
  return nodeKeyring.size > 0;
}

/** Zeroize and drop all in-memory X-Wing (and ML-DSA-65) secret material. */
export function clearNodeXWingKeyring(): void {
  for (const kp of nodeKeyring.values()) {
    kp.seed.fill(0);
    kp.secretKey.fill(0);
  }
  nodeKeyring.clear();
  activeNodeKeyId = null;
  clearNodeMlDsa65Keyring();
}

// ─── 1b. Home Node Local ML-DSA-65 Signing Keyring (RAM-only, Phase 2) ──────

const nodeSigKeyring = new Map<number, MlDsa65Keypair>();
let activeNodeSigKeyId: number | null = null;

/** Install ML-DSA-65 signing keypairs into RAM (typically active `gen` + `gen - 1`). */
export function setNodeMlDsa65Keyring(
  keys: readonly MlDsa65Keypair[],
  activeKeyId?: number,
): void {
  clearNodeMlDsa65Keyring();
  for (const kp of keys) {
    nodeSigKeyring.set(kp.keyId, kp);
  }
  if (activeKeyId !== undefined && nodeSigKeyring.has(activeKeyId)) {
    activeNodeSigKeyId = activeKeyId;
  } else if (keys[0] !== undefined) {
    activeNodeSigKeyId = keys[0].keyId;
  }
}

/** Derive and load the Home Node's active ML-DSA-65 signing keypair from the master seed. */
export async function initNodeMlDsa65FromMasterSeed(
  masterSeed: Uint8Array,
  explicitGen?: number,
): Promise<MlDsa65Keypair> {
  let gen = explicitGen;
  if (gen === undefined) {
    const stored = await kvGet(KEY_SELF_SIG_GEN, NS_SELF);
    const parsed = stored !== null ? Number.parseInt(stored, 10) : 0;
    gen = Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffff ? parsed : 0;
  }
  const active = deriveMlDsa65Keypair(masterSeed, gen);
  const ring: MlDsa65Keypair[] = [active];
  if (gen > 0) {
    ring.push(deriveMlDsa65Keypair(masterSeed, gen - 1));
  }
  setNodeMlDsa65Keyring(ring, gen);
  return active;
}

/** Increment active ML-DSA-65 generation and keep previous key in RAM. */
export async function rotateNodeMlDsa65Key(masterSeed: Uint8Array): Promise<MlDsa65Keypair> {
  const prevGen = activeNodeSigKeyId ?? 0;
  const nextGen = prevGen + 1;
  if (nextGen > 0xffff) {
    throw new Error('pqc: ML-DSA-65 key generation exhausted (max 65535)');
  }
  await kvSet(KEY_SELF_SIG_GEN, String(nextGen), NS_SELF);
  return initNodeMlDsa65FromMasterSeed(masterSeed, nextGen);
}

/** Return the active Home Node ML-DSA-65 signing keypair, or null if locked. */
export function getActiveNodeMlDsa65Key(): MlDsa65Keypair | null {
  if (activeNodeSigKeyId === null) return null;
  return nodeSigKeyring.get(activeNodeSigKeyId) ?? null;
}

/** Lookup a Home Node ML-DSA-65 signing keypair by `key_id`. */
export function getNodeMlDsa65KeyById(keyId: number): MlDsa65Keypair | null {
  return nodeSigKeyring.get(keyId) ?? null;
}

/** Zeroize and drop all in-memory ML-DSA-65 secret material. */
export function clearNodeMlDsa65Keyring(): void {
  for (const kp of nodeSigKeyring.values()) {
    kp.seed.fill(0);
    kp.secretKey.fill(0);
  }
  nodeSigKeyring.clear();
  activeNodeSigKeyId = null;
}

/** Convenience: initialize BOTH Home Node X-Wing and ML-DSA-65 keyrings from masterSeed. */
export async function initNodePqcFromMasterSeed(
  masterSeed: Uint8Array,
): Promise<{ xwing: XWingKeypair; mldsa65: MlDsa65Keypair }> {
  const xwing = await initNodeXWingFromMasterSeed(masterSeed);
  const mldsa65 = await initNodeMlDsa65FromMasterSeed(masterSeed);
  return { xwing, mldsa65 };
}

// ─── 2. Peer PQ Key Cache & Anti-Downgrade Pins ──────────────────────────────

export interface PeerPqKeyEntry {
  did: string;
  suite: PqcEncryptionSuiteName;
  keyId: number;
  publicKey: Uint8Array;
  publicKeyB64: string;
  pqPinned: boolean;
  verifiedAt: number;
}

interface PersistedPqKey {
  suite: PqcEncryptionSuiteName;
  key_id: number;
  public_key_b64: string;
  pq_pinned: boolean;
  verified_at: number;
}

const peerCache = new Map<string, PeerPqKeyEntry>();

/** Record and durably pin a verified peer X-Wing public key. */
export async function recordPeerPqKey(
  did: string,
  input: {
    keyId: number;
    publicKeyB64: string;
    suite?: PqcEncryptionSuiteName;
    verifiedAt?: number;
  },
): Promise<PeerPqKeyEntry> {
  const publicKey = decodeXWingPublicKeyB64(input.publicKeyB64);
  const suite = input.suite ?? DPQ2_SUITE_NAME_XWING_AES256GCM;
  const verifiedAt = input.verifiedAt ?? Date.now();
  const entry: PeerPqKeyEntry = {
    did,
    suite,
    keyId: input.keyId,
    publicKey,
    publicKeyB64: input.publicKeyB64.trim(),
    pqPinned: true,
    verifiedAt,
  };
  peerCache.set(did, entry);
  const persisted: PersistedPqKey = {
    suite,
    key_id: entry.keyId,
    public_key_b64: entry.publicKeyB64,
    pq_pinned: true,
    verified_at: verifiedAt,
  };
  await kvSet(did, JSON.stringify(persisted), NS_PEER);
  return entry;
}

/** Sync read of a cached/hydrated peer PQ key. */
export function getPeerPqKey(did: string): PeerPqKeyEntry | null {
  return peerCache.get(did) ?? null;
}

/** True iff `did` has previously presented a verified PQ key (anti-downgrade pin). */
export function isPeerPqPinned(did: string): boolean {
  return peerCache.get(did)?.pqPinned === true;
}

/** Owner escape hatch: explicitly clear a peer's PQ pin and cached key. */
export async function clearPeerPqPin(did: string): Promise<boolean> {
  peerCache.delete(did);
  return kvDelete(did, NS_PEER);
}

/** Hydrate all persisted peer PQ keys from `kv_store` into RAM on boot/unlock. */
export async function hydratePeerPqKeys(): Promise<number> {
  const entries = await kvList(NS_PEER);
  let loaded = 0;
  for (const row of entries) {
    try {
      const did = row.key.startsWith(`${NS_PEER}:`) ? row.key.slice(NS_PEER.length + 1) : row.key;
      const parsed = JSON.parse(row.value) as PersistedPqKey;
      const publicKey = decodeXWingPublicKeyB64(parsed.public_key_b64);
      peerCache.set(did, {
        did,
        suite: parsed.suite ?? DPQ2_SUITE_NAME_XWING_AES256GCM,
        keyId: parsed.key_id,
        publicKey,
        publicKeyB64: parsed.public_key_b64,
        pqPinned: parsed.pq_pinned !== false,
        verifiedAt: parsed.verified_at ?? row.updatedAt,
      });
      loaded++;
    } catch {
      // Skip corrupt row; fail-safe on hydration.
    }
  }
  return loaded;
}

// ─── 3. Paired-Device PQ Key Registry (CLI / Agent / Plugin / Staff) ─────────

export interface DevicePqKeyEntry {
  did: string;
  suite: PqcEncryptionSuiteName;
  keyId: number;
  publicKey: Uint8Array;
  publicKeyB64: string;
  pqPinned: boolean;
  registeredAt: number;
}

const deviceCache = new Map<string, DevicePqKeyEntry>();

/** Register (or rotate) a paired device's X-Wing public key and pin it to PQ. */
export async function registerDevicePqKey(
  deviceDid: string,
  publicKeyB64: string,
  keyId = 0,
): Promise<DevicePqKeyEntry> {
  if (!deviceDid || !deviceDid.startsWith('did:')) {
    throw new Error('pqc: device DID must start with did:');
  }
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 0xffff) {
    throw new Error('pqc: device key_id must be an integer in 0..65535');
  }
  const publicKey = decodeXWingPublicKeyB64(publicKeyB64);
  const registeredAt = Date.now();
  const entry: DevicePqKeyEntry = {
    did: deviceDid,
    suite: DPQ2_SUITE_NAME_XWING_AES256GCM,
    keyId,
    publicKey,
    publicKeyB64: publicKeyB64.trim(),
    pqPinned: true,
    registeredAt,
  };
  deviceCache.set(deviceDid, entry);
  const persisted: PersistedPqKey = {
    suite: entry.suite,
    key_id: entry.keyId,
    public_key_b64: entry.publicKeyB64,
    pq_pinned: true,
    verified_at: registeredAt,
  };
  await kvSet(deviceDid, JSON.stringify(persisted), NS_DEVICE);
  return entry;
}

/** Sync read of a paired device's X-Wing key (for RPC encrypt & downgrade check). */
export function getDevicePqKey(deviceDid: string): DevicePqKeyEntry | null {
  return deviceCache.get(deviceDid) ?? null;
}

/** True iff the paired device has registered an X-Wing key (anti-downgrade pin). */
export function isDevicePqPinned(deviceDid: string): boolean {
  return deviceCache.get(deviceDid)?.pqPinned === true;
}

/** Remove a revoked device's PQ encryption & signing keys from RAM and `kv_store`. */
export async function revokeDevicePqKey(deviceDid: string): Promise<boolean> {
  deviceCache.delete(deviceDid);
  deviceSigCache.delete(deviceDid);
  const a = await kvDelete(deviceDid, NS_DEVICE);
  const b = await kvDelete(deviceDid, NS_DEVICE_SIG);
  return a || b;
}

/** Hydrate all persisted device PQ keys (encryption + signing) from `kv_store` on boot/unlock. */
export async function hydrateDevicePqKeys(): Promise<number> {
  const entries = await kvList(NS_DEVICE);
  let loaded = 0;
  for (const row of entries) {
    try {
      const did = row.key.startsWith(`${NS_DEVICE}:`)
        ? row.key.slice(NS_DEVICE.length + 1)
        : row.key;
      const parsed = JSON.parse(row.value) as PersistedPqKey;
      const publicKey = decodeXWingPublicKeyB64(parsed.public_key_b64);
      deviceCache.set(did, {
        did,
        suite: parsed.suite ?? DPQ2_SUITE_NAME_XWING_AES256GCM,
        keyId: parsed.key_id,
        publicKey,
        publicKeyB64: parsed.public_key_b64,
        pqPinned: parsed.pq_pinned !== false,
        registeredAt: parsed.verified_at ?? row.updatedAt,
      });
      loaded++;
    } catch {
      // Skip corrupt row.
    }
  }
  await hydrateDevicePqSigningKeys();
  return loaded;
}

// ─── 4. Peer & Paired-Device ML-DSA-65 Signing Keys (Phase 2) ────────────────

export interface PqSigningKeyEntry {
  did: string;
  suite: PqcSigningSuiteName;
  keyId: number;
  publicKey: Uint8Array;
  publicKeyB64: string;
  /** Additional retired verification keys keyed by `key_id` for rotation overlap. */
  previousKeys: Record<number, Uint8Array>;
  pqPinned: boolean;
  verifiedAt: number;
}

interface PersistedPqSigKey {
  suite: PqcSigningSuiteName;
  key_id: number;
  public_key_b64: string;
  previous?: Record<string, string>;
  pq_pinned: boolean;
  verified_at: number;
}

const peerSigCache = new Map<string, PqSigningKeyEntry>();
const deviceSigCache = new Map<string, PqSigningKeyEntry>();

/** Record and durably pin a verified peer ML-DSA-65 signing key. */
export async function recordPeerPqSigningKey(
  did: string,
  input: {
    keyId: number;
    publicKeyB64: string;
    previous?: readonly { key_id: number; public_key_b64: string }[];
    verifiedAt?: number;
  },
): Promise<PqSigningKeyEntry> {
  const publicKey = decodeMlDsa65PublicKeyB64(input.publicKeyB64);
  const verifiedAt = input.verifiedAt ?? Date.now();
  const previousKeys: Record<number, Uint8Array> = {};
  const previousB64: Record<string, string> = {};
  for (const prev of input.previous ?? []) {
    previousKeys[prev.key_id] = decodeMlDsa65PublicKeyB64(prev.public_key_b64);
    previousB64[String(prev.key_id)] = prev.public_key_b64.trim();
  }
  const entry: PqSigningKeyEntry = {
    did,
    suite: MLDSA65_SUITE_NAME,
    keyId: input.keyId,
    publicKey,
    publicKeyB64: input.publicKeyB64.trim(),
    previousKeys,
    pqPinned: true,
    verifiedAt,
  };
  peerSigCache.set(did, entry);
  const persisted: PersistedPqSigKey = {
    suite: MLDSA65_SUITE_NAME,
    key_id: entry.keyId,
    public_key_b64: entry.publicKeyB64,
    ...(Object.keys(previousB64).length > 0 ? { previous: previousB64 } : {}),
    pq_pinned: true,
    verified_at: verifiedAt,
  };
  await kvSet(did, JSON.stringify(persisted), NS_PEER_SIG);
  return entry;
}

export function getPeerPqSigningKey(did: string): PqSigningKeyEntry | null {
  return peerSigCache.get(did) ?? null;
}

export function isPeerPqSigningPinned(did: string): boolean {
  return peerSigCache.get(did)?.pqPinned === true;
}

export async function clearPeerPqSigningPin(did: string): Promise<boolean> {
  peerSigCache.delete(did);
  return kvDelete(did, NS_PEER_SIG);
}

export async function hydratePeerPqSigningKeys(): Promise<number> {
  const entries = await kvList(NS_PEER_SIG);
  let loaded = 0;
  for (const row of entries) {
    try {
      const did = row.key.startsWith(`${NS_PEER_SIG}:`)
        ? row.key.slice(NS_PEER_SIG.length + 1)
        : row.key;
      const parsed = JSON.parse(row.value) as PersistedPqSigKey;
      const publicKey = decodeMlDsa65PublicKeyB64(parsed.public_key_b64);
      const previousKeys: Record<number, Uint8Array> = {};
      for (const [kid, b64] of Object.entries(parsed.previous ?? {})) {
        previousKeys[Number.parseInt(kid, 10)] = decodeMlDsa65PublicKeyB64(b64);
      }
      peerSigCache.set(did, {
        did,
        suite: parsed.suite ?? MLDSA65_SUITE_NAME,
        keyId: parsed.key_id,
        publicKey,
        publicKeyB64: parsed.public_key_b64,
        previousKeys,
        pqPinned: parsed.pq_pinned !== false,
        verifiedAt: parsed.verified_at ?? row.updatedAt,
      });
      loaded++;
    } catch {
      // Skip corrupt row.
    }
  }
  return loaded;
}

/** Register (or rotate) a paired device's ML-DSA-65 signing key and pin hybrid HTTP auth. */
export async function registerDevicePqSigningKey(
  deviceDid: string,
  publicKeyB64: string,
  keyId = 0,
): Promise<PqSigningKeyEntry> {
  if (!deviceDid || !deviceDid.startsWith('did:')) {
    throw new Error('pqc: device DID must start with did:');
  }
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 0xffff) {
    throw new Error('pqc: device signing key_id must be an integer in 0..65535');
  }
  const publicKey = decodeMlDsa65PublicKeyB64(publicKeyB64);
  const verifiedAt = Date.now();
  const entry: PqSigningKeyEntry = {
    did: deviceDid,
    suite: MLDSA65_SUITE_NAME,
    keyId,
    publicKey,
    publicKeyB64: publicKeyB64.trim(),
    previousKeys: {},
    pqPinned: true,
    verifiedAt,
  };
  deviceSigCache.set(deviceDid, entry);
  const persisted: PersistedPqSigKey = {
    suite: MLDSA65_SUITE_NAME,
    key_id: entry.keyId,
    public_key_b64: entry.publicKeyB64,
    pq_pinned: true,
    verified_at: verifiedAt,
  };
  await kvSet(deviceDid, JSON.stringify(persisted), NS_DEVICE_SIG);
  return entry;
}

export function getDevicePqSigningKey(deviceDid: string): PqSigningKeyEntry | null {
  return deviceSigCache.get(deviceDid) ?? null;
}

export function isDevicePqSigningPinned(deviceDid: string): boolean {
  return deviceSigCache.get(deviceDid)?.pqPinned === true;
}

export async function revokeDevicePqSigningKey(deviceDid: string): Promise<boolean> {
  deviceSigCache.delete(deviceDid);
  return kvDelete(deviceDid, NS_DEVICE_SIG);
}

export async function hydrateDevicePqSigningKeys(): Promise<number> {
  const entries = await kvList(NS_DEVICE_SIG);
  let loaded = 0;
  for (const row of entries) {
    try {
      const did = row.key.startsWith(`${NS_DEVICE_SIG}:`)
        ? row.key.slice(NS_DEVICE_SIG.length + 1)
        : row.key;
      const parsed = JSON.parse(row.value) as PersistedPqSigKey;
      const publicKey = decodeMlDsa65PublicKeyB64(parsed.public_key_b64);
      deviceSigCache.set(did, {
        did,
        suite: parsed.suite ?? MLDSA65_SUITE_NAME,
        keyId: parsed.key_id,
        publicKey,
        publicKeyB64: parsed.public_key_b64,
        previousKeys: {},
        pqPinned: parsed.pq_pinned !== false,
        verifiedAt: parsed.verified_at ?? row.updatedAt,
      });
      loaded++;
    } catch {
      // Skip corrupt row.
    }
  }
  return loaded;
}

/** Reset all in-memory PQC caches (for tests & node lock/wipe). */
export function resetPqcState(): void {
  clearNodeXWingKeyring();
  peerCache.clear();
  deviceCache.clear();
  peerSigCache.clear();
  deviceSigCache.clear();
}
