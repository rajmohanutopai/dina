/**
 * PDS-direct publication & verified discovery for `com.dinakernel.crypto.encryptionKey`.
 *
 * Implements `docs/PQC_ARCHITECTURE.md` §4.4 (Q4: PDS-direct lookup, zero
 * AppView deployment dependency):
 *   - Home Nodes publish their active X-Wing public key at
 *     `at://<did>/com.dinakernel.crypto.encryptionKey/self`, signed by
 *     `#dina_signing` (`dina_sig`).
 *   - Outbound D2D senders resolve the recipient's PDS from `#atproto_pds`,
 *     fetch the singleton record, verify `dina_sig` against the peer's
 *     `did:plc` `#dina_signing` Ed25519 key, and pin PQ (`recordPeerPqKey`).
 *   - Anti-downgrade (PQC-I6): once a peer is PQ-pinned, a missing or
 *     tampered PDS record NEVER silently downgrades to classical v1 NaCl.
 */

import {
  PqcDowngradeError,
  buildSignedPqcEncryptionKeyRecord,
  buildSignedPqcSigningKeyRecord,
  defaultFetch,
  getPeerPqKey,
  getPeerPqSigningKey,
  isPeerPqPinned,
  isPeerPqSigningPinned,
  recordPeerPqKey,
  recordPeerPqSigningKey,
  verify,
  type MlDsa65Keypair,
  type PeerPqKeyEntry,
  type PqSigningKeyEntry,
  type XWingKeypair,
} from '@dina/core';
import {
  PQC_ENCRYPTION_KEY_COLLECTION,
  PQC_ENCRYPTION_KEY_RKEY,
  PQC_SIGNING_KEY_COLLECTION,
  PQC_SIGNING_KEY_RKEY,
  validatePqcEncryptionKeyRecord,
  validatePqcSigningKeyRecord,
  verifyPqcEncryptionKeyRecord,
  verifyPqcSigningKeyRecord,
  type PqcEncryptionKeyRecord,
  type PqcEncryptionKeyRetiredEntry,
  type PqcSigningKeyRecord,
  type PqcSigningKeyRetiredEntry,
} from '@dina/protocol';

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;

export interface DidDocServiceLike {
  id: string;
  type: string;
  serviceEndpoint: string;
}

export interface DidDocWithServices {
  service?: readonly DidDocServiceLike[];
}

/** Extract the `#atproto_pds` service endpoint URL from a resolved DID document. */
export function extractPdsEndpointFromDidDoc(doc: DidDocWithServices): string | null {
  const services = doc.service;
  if (!Array.isArray(services)) return null;
  for (const s of services) {
    if (!s || typeof s.serviceEndpoint !== 'string' || s.serviceEndpoint.trim() === '') continue;
    if (
      s.id === '#atproto_pds' ||
      s.id.endsWith('#atproto_pds') ||
      s.type === 'AtprotoPersonalDataServer'
    ) {
      return s.serviceEndpoint.trim().replace(/\/$/, '');
    }
  }
  return null;
}

export interface PublishNodeEncryptionKeyOptions {
  pdsUrl: string;
  accessJwt: string;
  did: string;
  activeKey: Pick<XWingKeypair, 'keyId' | 'publicKeyB64'>;
  ed25519PrivateKey: Uint8Array;
  previous?: PqcEncryptionKeyRetiredEntry[];
  fetch?: typeof globalThis.fetch;
}

export interface PublishNodeEncryptionKeyResult {
  uri: string;
  cid: string;
  record: PqcEncryptionKeyRecord;
}

/**
 * Sign and publish `com.dinakernel.crypto.encryptionKey` (`rkey = "self"`)
 * to the Home Node's ATProto PDS via `com.atproto.repo.putRecord`.
 */
export async function publishNodeEncryptionKeyToPds(
  opts: PublishNodeEncryptionKeyOptions,
): Promise<PublishNodeEncryptionKeyResult> {
  const record = buildSignedPqcEncryptionKeyRecord(
    opts.did,
    opts.activeKey,
    opts.ed25519PrivateKey,
    { previous: opts.previous },
  );
  const fetchFn = opts.fetch ?? defaultFetch();
  const baseUrl = opts.pdsUrl.replace(/\/$/, '');
  const resp = await fetchFn(`${baseUrl}/xrpc/com.atproto.repo.putRecord`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.accessJwt}`,
    },
    body: JSON.stringify({
      repo: opts.did,
      collection: PQC_ENCRYPTION_KEY_COLLECTION,
      rkey: PQC_ENCRYPTION_KEY_RKEY,
      record,
    }),
  });
  if (!resp.ok) {
    throw new Error(`pqc: PDS putRecord failed (${resp.status})`);
  }
  const data = (await resp.json()) as { uri?: string; cid?: string };
  return {
    uri: data.uri ?? `at://${opts.did}/${PQC_ENCRYPTION_KEY_COLLECTION}/${PQC_ENCRYPTION_KEY_RKEY}`,
    cid: data.cid ?? '',
    record,
  };
}

export interface ResolvePeerEncryptionKeyOptions {
  did: string;
  didDocument: DidDocWithServices;
  signingPublicKey: Uint8Array;
  fetch?: typeof globalThis.fetch;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fresh?: boolean;
}

/**
 * Resolve, cryptographically verify, and pin a peer's `DPQ2` X-Wing public key
 * directly from their ATProto PDS (`#atproto_pds`).
 *
 * Returns:
 *   - `PeerPqKeyEntry` when a verified PQ key is found (cached or fetched).
 *   - `null` when the peer is legacy/unpinned and publishes no PQ key yet.
 *
 * Throws `PqcDowngradeError` if the peer is already PQ-pinned and the PDS
 * omits or tampers with the key (fail-closed, PQC-I6).
 */
export async function resolvePeerEncryptionKey(
  opts: ResolvePeerEncryptionKeyOptions,
): Promise<PeerPqKeyEntry | null> {
  const ttlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cached = getPeerPqKey(opts.did);
  if (cached !== null && opts.fresh !== true && Date.now() - cached.verifiedAt < ttlMs) {
    return cached;
  }

  const pdsUrl = extractPdsEndpointFromDidDoc(opts.didDocument);
  if (pdsUrl === null) {
    if (cached !== null) return cached;
    if (isPeerPqPinned(opts.did)) {
      throw new PqcDowngradeError(
        `pqc: peer ${opts.did} is PQ-pinned but DID doc has no #atproto_pds endpoint`,
      );
    }
    return null;
  }

  const fetchFn = opts.fetch ?? defaultFetch();
  const url =
    `${pdsUrl}/xrpc/com.atproto.repo.getRecord` +
    `?repo=${encodeURIComponent(opts.did)}` +
    `&collection=${encodeURIComponent(PQC_ENCRYPTION_KEY_COLLECTION)}` +
    `&rkey=${encodeURIComponent(PQC_ENCRYPTION_KEY_RKEY)}`;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetchFn(url, {
      headers: { Accept: 'application/json' },
      signal: abort.signal,
    });
    if (resp.status === 404 || resp.status === 400) {
      // Record not published on peer's PDS.
      if (isPeerPqPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} is PQ-pinned but PDS no longer serves encryptionKey record`,
        );
      }
      return null;
    }
    if (!resp.ok) {
      // Transient PDS error: keep cached verified key if we have one.
      if (cached !== null) return cached;
      if (isPeerPqPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} is PQ-pinned and PDS lookup failed (${resp.status})`,
        );
      }
      return null;
    }

    const body = (await resp.json()) as { value?: unknown };
    const record = body?.value;
    if (validatePqcEncryptionKeyRecord(record) !== null) {
      if (isPeerPqPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} returned malformed encryptionKey record`,
        );
      }
      return null;
    }

    const typedRecord = record as PqcEncryptionKeyRecord;
    const sigOk = verifyPqcEncryptionKeyRecord(
      opts.did,
      typedRecord,
      opts.signingPublicKey,
      verify,
    );
    if (!sigOk) {
      if (isPeerPqPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} encryptionKey signature verification failed`,
        );
      }
      return null;
    }

    return await recordPeerPqKey(opts.did, {
      keyId: typedRecord.active.key_id,
      publicKeyB64: typedRecord.active.public_key_b64,
      suite: typedRecord.active.suite,
    });
  } catch (err) {
    if (err instanceof PqcDowngradeError) throw err;
    // Network timeout/outage: reuse verified cached key if present.
    if (cached !== null) return cached;
    if (isPeerPqPinned(opts.did)) {
      throw new PqcDowngradeError(
        `pqc: peer ${opts.did} is PQ-pinned and PDS lookup failed`,
      );
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Phase 2: ML-DSA-65 Signing Key Publication & Discovery ──────────────────

export interface PublishNodeSigningKeyOptions {
  pdsUrl: string;
  accessJwt: string;
  did: string;
  activeKey: Pick<MlDsa65Keypair, 'keyId' | 'publicKeyB64'>;
  ed25519PrivateKey: Uint8Array;
  previous?: PqcSigningKeyRetiredEntry[];
  fetch?: typeof globalThis.fetch;
}

export interface PublishNodeSigningKeyResult {
  uri: string;
  cid: string;
  record: PqcSigningKeyRecord;
}

/**
 * Sign and publish `com.dinakernel.crypto.signingKey` (`rkey = "self"`)
 * to the Home Node's ATProto PDS via `com.atproto.repo.putRecord`.
 */
export async function publishNodeSigningKeyToPds(
  opts: PublishNodeSigningKeyOptions,
): Promise<PublishNodeSigningKeyResult> {
  const record = buildSignedPqcSigningKeyRecord(
    opts.did,
    opts.activeKey,
    opts.ed25519PrivateKey,
    { previous: opts.previous },
  );
  const fetchFn = opts.fetch ?? defaultFetch();
  const baseUrl = opts.pdsUrl.replace(/\/$/, '');
  const resp = await fetchFn(`${baseUrl}/xrpc/com.atproto.repo.putRecord`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.accessJwt}`,
    },
    body: JSON.stringify({
      repo: opts.did,
      collection: PQC_SIGNING_KEY_COLLECTION,
      rkey: PQC_SIGNING_KEY_RKEY,
      record,
    }),
  });
  if (!resp.ok) {
    throw new Error(`pqc: PDS putRecord (signingKey) failed (${resp.status})`);
  }
  const data = (await resp.json()) as { uri?: string; cid?: string };
  return {
    uri: data.uri ?? `at://${opts.did}/${PQC_SIGNING_KEY_COLLECTION}/${PQC_SIGNING_KEY_RKEY}`,
    cid: data.cid ?? '',
    record,
  };
}

export interface ResolvePeerSigningKeyOptions {
  did: string;
  didDocument: DidDocWithServices;
  signingPublicKey: Uint8Array;
  fetch?: typeof globalThis.fetch;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fresh?: boolean;
}

/**
 * Resolve, cryptographically verify, and pin a peer's ML-DSA-65 signing key
 * directly from their ATProto PDS (`#atproto_pds`).
 *
 * Throws `PqcDowngradeError` if the peer is already PQ-signing-pinned and the
 * PDS omits or tampers with the key (fail-closed, PQC-I6).
 */
export async function resolvePeerSigningKey(
  opts: ResolvePeerSigningKeyOptions,
): Promise<PqSigningKeyEntry | null> {
  const ttlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cached = getPeerPqSigningKey(opts.did);
  if (cached !== null && opts.fresh !== true && Date.now() - cached.verifiedAt < ttlMs) {
    return cached;
  }

  const pdsUrl = extractPdsEndpointFromDidDoc(opts.didDocument);
  if (pdsUrl === null) {
    if (cached !== null) return cached;
    if (isPeerPqSigningPinned(opts.did)) {
      throw new PqcDowngradeError(
        `pqc: peer ${opts.did} is PQ-signing-pinned but DID doc has no #atproto_pds endpoint`,
      );
    }
    return null;
  }

  const fetchFn = opts.fetch ?? defaultFetch();
  const url =
    `${pdsUrl}/xrpc/com.atproto.repo.getRecord` +
    `?repo=${encodeURIComponent(opts.did)}` +
    `&collection=${encodeURIComponent(PQC_SIGNING_KEY_COLLECTION)}` +
    `&rkey=${encodeURIComponent(PQC_SIGNING_KEY_RKEY)}`;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetchFn(url, {
      headers: { Accept: 'application/json' },
      signal: abort.signal,
    });
    if (resp.status === 404 || resp.status === 400) {
      if (isPeerPqSigningPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} is PQ-signing-pinned but PDS no longer serves signingKey record`,
        );
      }
      return null;
    }
    if (!resp.ok) {
      if (cached !== null) return cached;
      if (isPeerPqSigningPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} is PQ-signing-pinned and PDS lookup failed (${resp.status})`,
        );
      }
      return null;
    }

    const body = (await resp.json()) as { value?: unknown };
    const record = body?.value;
    if (validatePqcSigningKeyRecord(record) !== null) {
      if (isPeerPqSigningPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} returned malformed signingKey record`,
        );
      }
      return null;
    }

    const typedRecord = record as PqcSigningKeyRecord;
    const sigOk = verifyPqcSigningKeyRecord(
      opts.did,
      typedRecord,
      opts.signingPublicKey,
      verify,
    );
    if (!sigOk) {
      if (isPeerPqSigningPinned(opts.did)) {
        throw new PqcDowngradeError(
          `pqc: peer ${opts.did} signingKey signature verification failed`,
        );
      }
      return null;
    }

    return await recordPeerPqSigningKey(opts.did, {
      keyId: typedRecord.active.key_id,
      publicKeyB64: typedRecord.active.public_key_b64,
    });
  } catch (err) {
    if (err instanceof PqcDowngradeError) throw err;
    if (cached !== null) return cached;
    if (isPeerPqSigningPinned(opts.did)) {
      throw new PqcDowngradeError(
        `pqc: peer ${opts.did} is PQ-signing-pinned and PDS lookup failed`,
      );
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
