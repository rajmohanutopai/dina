/**
 * Device pairing route — POST /v1/devices registers a paired device
 * (role in rich/thin/cli/agent). The list/get/delete helpers were
 * speculative ports; paired devices are managed via the registry
 * module directly.
 */

import { randomBytes } from '@noble/ciphers/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { registerDevice as registerDeviceAuth } from '../../auth/caller_type';
import { decodeMlDsa65PublicKeyB64, decodeXWingPublicKeyB64 } from '../../crypto/pqc';
import {
  getActiveNodeMlDsa65Key,
  getActiveNodeXWingKey,
  registerDevicePqKey,
  registerDevicePqSigningKey,
  revokeDevicePqKey,
} from '../../crypto/pqc_store';
import {
  getDeviceByDID,
  registerDevice,
  persistDeviceDurable,
  revokeDeviceDurable,
  type DeviceRole,
} from '../../devices/registry';
import { multibaseToPublicKey } from '../../identity/did';

import type { CoreRouter } from '../router';

const VALID_ROLES = new Set<string>(['rich', 'thin', 'cli', 'agent']);

export function registerDevicesRoutes(router: CoreRouter): void {
  router.delete('/v1/devices/self', async (req) => {
    const callerDID = req.callerDID ?? '';
    if (callerDID === '') {
      return { status: 401, body: { error: 'unauthenticated: no caller DID' } };
    }
    const device = getDeviceByDID(callerDID);
    if (device === null) {
      return { status: 404, body: { error: 'device not found' } };
    }

    const result = await revokeDeviceDurable(device.deviceId);
    if (!result.durable) {
      // Access is cut in memory even when persistence fails, but do not tell
      // the client cleanup is complete until the tombstone and cascades stick.
      return {
        status: 503,
        body: {
          error:
            'device revocation is unfinished: access is cut, and Core keeps retrying the durable write; call again to check',
        },
      };
    }
    await revokeDevicePqKey(device.did);
    return { status: 204 };
  });

  // PQC Phase 1 & 2: allow an already-paired device/agent/CLI to register or
  // rotate its X-Wing encryption key and/or ML-DSA-65 signing key without
  // re-pairing, and fetch the Home Node's active PQ keys inside a signed response.
  router.put('/v1/devices/self/pq-key', async (req) => {
    const callerDID = req.callerDID ?? '';
    if (callerDID === '') {
      return { status: 401, body: { error: 'unauthenticated: no caller DID' } };
    }
    const device = getDeviceByDID(callerDID);
    if (device === null || device.revoked) {
      return { status: 404, body: { error: 'device not found' } };
    }
    const body = (req.body as Record<string, unknown> | undefined) ?? {};
    const xwingPubB64 =
      typeof body.xwing_public_key_b64 === 'string' ? body.xwing_public_key_b64.trim() : '';
    const keyId =
      typeof body.xwing_key_id === 'number' &&
      Number.isInteger(body.xwing_key_id) &&
      body.xwing_key_id >= 0 &&
      body.xwing_key_id <= 0xffff
        ? body.xwing_key_id
        : 0;
    const mldsa65PubB64 =
      typeof body.mldsa65_public_key_b64 === 'string' ? body.mldsa65_public_key_b64.trim() : '';
    const mldsa65KeyId =
      typeof body.mldsa65_key_id === 'number' &&
      Number.isInteger(body.mldsa65_key_id) &&
      body.mldsa65_key_id >= 0 &&
      body.mldsa65_key_id <= 0xffff
        ? body.mldsa65_key_id
        : 0;
    if (xwingPubB64 === '' && mldsa65PubB64 === '') {
      return {
        status: 400,
        body: {
          error: 'at least one of xwing_public_key_b64 or mldsa65_public_key_b64 is required',
        },
      };
    }
    if (xwingPubB64 !== '') {
      try {
        decodeXWingPublicKeyB64(xwingPubB64);
      } catch {
        return {
          status: 400,
          body: {
            error: 'xwing_public_key_b64 must be valid base64 of a 1216-byte X-Wing public key',
          },
        };
      }
    }
    if (mldsa65PubB64 !== '') {
      try {
        decodeMlDsa65PublicKeyB64(mldsa65PubB64);
      } catch {
        return {
          status: 400,
          body: {
            error:
              'mldsa65_public_key_b64 must be valid base64 of a 1952-byte ML-DSA-65 public key',
          },
        };
      }
    }

    if (xwingPubB64 !== '') {
      await registerDevicePqKey(callerDID, xwingPubB64, keyId);
    }
    if (mldsa65PubB64 !== '') {
      await registerDevicePqSigningKey(callerDID, mldsa65PubB64, mldsa65KeyId);
    }
    const activeNodeXWing = getActiveNodeXWingKey();
    const activeNodeMlDsa65 = getActiveNodeMlDsa65Key();
    return {
      status: 200,
      body: {
        registered: true,
        device_did: callerDID,
        ...(xwingPubB64 !== '' ? { xwing_key_id: keyId } : {}),
        ...(mldsa65PubB64 !== '' ? { mldsa65_key_id: mldsa65KeyId } : {}),
        ...(activeNodeXWing !== null
          ? {
              node_xwing_public_key_b64: activeNodeXWing.publicKeyB64,
              node_xwing_key_id: activeNodeXWing.keyId,
              node_xwing_pub_hash: activeNodeXWing.publicKeyHashHex,
            }
          : {}),
        ...(activeNodeMlDsa65 !== null
          ? {
              node_mldsa65_public_key_b64: activeNodeMlDsa65.publicKeyB64,
              node_mldsa65_key_id: activeNodeMlDsa65.keyId,
            }
          : {}),
      },
    };
  });

  router.post('/v1/devices', async (req) => {
    const body = (req.body as Record<string, unknown> | undefined) ?? {};
    const name = typeof body.name === 'string' ? body.name : '';
    const publicKeyMultibase =
      typeof body.publicKeyMultibase === 'string' ? body.publicKeyMultibase : '';
    const role = typeof body.role === 'string' ? body.role : 'rich';

    if (name === '') return { status: 400, body: { error: 'name is required' } };
    if (publicKeyMultibase === '')
      return { status: 400, body: { error: 'publicKeyMultibase is required' } };
    if (!VALID_ROLES.has(role)) {
      return {
        status: 400,
        body: { error: `role must be one of: ${[...VALID_ROLES].join(', ')}` },
      };
    }
    // Round-13 #18: reject an UNDECODABLE key at the production boundary.
    // `registerDevice` has a `did:key:${raw}` fallback for TEST FIXTURES (mock
    // multibase strings); without this guard the production route would persist
    // that unusable fake DID. A real device must present a decodable Ed25519
    // multibase key.
    try {
      multibaseToPublicKey(publicKeyMultibase);
    } catch {
      return { status: 400, body: { error: 'publicKeyMultibase is not a valid multibase key' } };
    }

    try {
      const device = registerDevice(name, publicKeyMultibase, role as DeviceRole);
      // Issue #19: also register the DID in the auth caller-type table so
      // subsequent signed calls (especially agent-pull /v1/workflow/tasks/*)
      // resolve to the correct caller type instead of 'unknown'.
      registerDeviceAuth(device.did, device.deviceName);
      // Round-13 #17: await DURABLE persistence before 201, mirroring the pairing
      // route's P2.10 seam — `registerDevice` fire-and-forgets the SQL write, so a
      // persistence failure would otherwise leave a device usable until restart
      // then silently removed. On failure, roll back the in-memory + auth
      // registration (durable revoke) and return a generic 503 (no storage
      // internals leaked; raw detail logged server-side under a diag id).
      try {
        await persistDeviceDurable(device.deviceId);
      } catch (persistErr) {
        const diagId = bytesToHex(randomBytes(4));
        const detail = persistErr instanceof Error ? persistErr.message : String(persistErr);
        console.error(`[devices] device persistence failed (diag=${diagId}): ${detail}`);
        try {
          await revokeDeviceDurable(device.deviceId);
        } catch {
          /* best-effort rollback — the 503 already reflects failure */
        }
        return { status: 503, body: { error: 'device: server error', diag_id: diagId } };
      }
      return {
        status: 201,
        body: {
          deviceId: device.deviceId,
          did: device.did,
          deviceName: device.deviceName,
          role: device.role,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('already registered') ? 409 : 400;
      return { status, body: { error: msg } };
    }
  });
}
