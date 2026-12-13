/**
 * Device-pairing routes — two-phase handshake.
 *
 *   POST /v1/pair/initiate   (admin) — generate a short-lived code for
 *                            an upcoming device. Body captures the
 *                            device name + intended role so the
 *                            completion step can honour them without
 *                            the agent having to re-send.
 *   POST /v1/pair/complete   (public) — unauthenticated-by-caller on
 *                            purpose: the requesting device doesn't
 *                            have a paired DID yet. The code itself
 *                            is the credential; the ceremony module
 *                            enforces single-use + brute-force
 *                            caps + TTL expiry. On success the device
 *                            is registered in both the device registry
 *                            AND the auth caller-type table so its
 *                            subsequent signed RPCs pass the admin /
 *                            agent / device authz gate.
 *
 * Port of main-dina's `dina-admin device pair` flow: admin creates
 * the code on the Home Node, agent side presents it via
 * `dina configure --pairing-code ...`.
 */

import { randomBytes } from '@noble/ciphers/utils.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { ensureDefaultAgentGatingPolicy } from '../../agent/gating_policy';
import { grantStandingAccess } from '../../agent/standing_grants';
import { resolveAgentScope, type AgentScope } from '../../auth/agent_scope';
import { decodeMlDsa65PublicKeyB64, decodeXWingPublicKeyB64 } from '../../crypto/pqc';
import {
  getActiveNodeMlDsa65Key,
  getActiveNodeXWingKey,
  registerDevicePqKey,
  registerDevicePqSigningKey,
} from '../../crypto/pqc_store';
import { getDevice, persistDeviceDurable, revokeDeviceDurable } from '../../devices/registry';
import {
  generatePairingCode,
  completePairing,
  getPairingIntent,
  restorePairingCode,
} from '../../pairing/ceremony';
import { getPersona } from '../../persona/service';

import type { DeviceRole } from '../../devices/registry';
import type { CoreRouter } from '../router';

/** Roles `/v1/pair/initiate` may mint. */
const VALID_ROLES = new Set<string>(['rich', 'thin', 'cli', 'agent', 'plugin', 'staff']);

/**
 * Roles a pending code may carry to `/v1/pair/complete`: the above, plus
 * `owner` (WEB_OWNER_SURFACE_PLAN §3.3). Owner codes are minted only by the
 * owner-setup route, behind the owner's credential and presence; this
 * route's initiate never mints one, whoever calls it.
 */
const COMPLETE_ROLES = new Set<string>([...VALID_ROLES, 'owner']);

/**
 * Wire-aliases for `role` accepted from external callers that follow
 * the Go production CLI's `user|agent` taxonomy. Lite's internal
 * device registry uses the richer `rich|thin|cli|agent` set; `user`
 * (a personal command-line interface) maps to Lite's `cli`. Without
 * this, `dina configure --role user` against a Lite home node
 * 400s — the CLI is correct against Go's wire and Lite must accept
 * the same shape.
 */
const ROLE_ALIASES: Record<string, string> = {
  user: 'cli',
};

function normaliseRole(raw: string): string {
  return ROLE_ALIASES[raw] ?? raw;
}

export function registerPairRoutes(router: CoreRouter): void {
  router.post('/v1/pair/initiate', async (req) => {
    const body = (req.body as Record<string, unknown> | undefined) ?? {};
    const deviceName = typeof body.device_name === 'string' ? body.device_name.trim() : '';
    const role = normaliseRole(typeof body.role === 'string' ? body.role : 'rich');

    if (deviceName === '') {
      return { status: 400, body: { error: 'device_name is required' } };
    }
    if (!VALID_ROLES.has(role)) {
      return {
        status: 400,
        body: { error: `role must be one of: ${[...VALID_ROLES].join(', ')}` },
      };
    }
    // Item C — agent_scope is a privilege boundary the admin fixes HERE at
    // initiate (like role). A present-but-invalid value is rejected; an omitted
    // one leaves the device unscoped (the auth layer defaults an agent/plugin
    // caller to 'runner'). It is meaningful only for an agent/plugin device.
    let scope: AgentScope | undefined;
    if (body.scope !== undefined) {
      scope = resolveAgentScope(typeof body.scope === 'string' ? body.scope : null);
      if (scope === undefined) {
        return { status: 400, body: { error: 'scope must be one of: coding, runner, node, dot' } };
      }
    }

    // REAL_LIFE_FIXES_2 §7.2: the standard personas the owner ticks for an
    // agent; none by default. Each must exist and be standard.
    let standardPersonas: string[] | undefined;
    if (body.standard_personas !== undefined) {
      if (
        !Array.isArray(body.standard_personas) ||
        body.standard_personas.some((p) => typeof p !== 'string')
      ) {
        return {
          status: 400,
          body: { error: 'standard_personas must be an array of persona names' },
        };
      }
      if (role !== 'agent') {
        return { status: 400, body: { error: 'standard_personas applies to agent pairings only' } };
      }
      standardPersonas = [
        ...new Set(
          (body.standard_personas as string[]).map((p) => p.trim()).filter((p) => p !== ''),
        ),
      ];
      const bad = standardPersonas.filter((p) => getPersona(p)?.tier !== 'standard');
      if (bad.length > 0) {
        return { status: 400, body: { error: `not a standard persona: ${bad.join(', ')}` } };
      }
    }

    try {
      const { code, expiresAt } = generatePairingCode({
        deviceName,
        role: role as DeviceRole,
        ...(scope !== undefined ? { scope } : {}),
        ...(standardPersonas !== undefined ? { standardPersonas } : {}),
      });
      return {
        status: 201,
        body: {
          code,
          expires_at: expiresAt,
          device_name: deviceName,
          role,
          ...(scope !== undefined ? { scope } : {}),
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Only "max pending codes exceeded" / collision retry exhaustion
      // produce this path today. Both are operator-visible — bubble
      // the message so the admin UI can surface it.
      return { status: 503, body: { error: msg } };
    }
  });

  router.post(
    '/v1/pair/complete',
    async (req) => {
      const body = (req.body as Record<string, unknown> | undefined) ?? {};
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      // dina-cli sends `public_key_multibase` (matches main-dina's wire
      // contract); accept `public_key` as a short-alias for simple
      // callers / tests.
      const publicKeyMultibase =
        typeof body.public_key_multibase === 'string'
          ? body.public_key_multibase.trim()
          : typeof body.public_key === 'string'
            ? body.public_key.trim()
            : '';

      if (code === '') return { status: 400, body: { error: 'code is required' } };
      if (publicKeyMultibase === '') {
        return { status: 400, body: { error: 'public_key is required' } };
      }

      // Optional PQ X-Wing public key supplied by PQ-capable clients (PQC Phase 1).
      const xwingPubB64 =
        typeof body.xwing_public_key_b64 === 'string' ? body.xwing_public_key_b64.trim() : '';
      const xwingKeyId =
        typeof body.xwing_key_id === 'number' &&
        Number.isInteger(body.xwing_key_id) &&
        body.xwing_key_id >= 0 &&
        body.xwing_key_id <= 0xffff
          ? body.xwing_key_id
          : 0;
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

      // Optional PQ ML-DSA-65 signing public key supplied by Phase 2 clients.
      const mldsa65PubB64 =
        typeof body.mldsa65_public_key_b64 === 'string' ? body.mldsa65_public_key_b64.trim() : '';
      const mldsa65KeyId =
        typeof body.mldsa65_key_id === 'number' &&
        Number.isInteger(body.mldsa65_key_id) &&
        body.mldsa65_key_id >= 0 &&
        body.mldsa65_key_id <= 0xffff
          ? body.mldsa65_key_id
          : 0;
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

      // Look up the pair intent first. A null intent means the code
      // isn't a known pending entry — invalid / expired / used. Let
      // `completePairing` produce the canonical error message for
      // that path (it also records the failed-attempt counter).
      const intent = getPairingIntent(code);
      const overrideName = typeof body.device_name === 'string' ? body.device_name.trim() : '';
      // A staff device's name is the owner's words: the settings card names
      // the proposer by it (JIFFY review item 3), so a completing device may
      // not rename itself there. Other roles keep the label override.
      const ownerNamed =
        (intent?.role === 'staff' || intent?.role === 'owner') &&
        intent.deviceName !== undefined &&
        intent.deviceName !== '';
      const deviceName = ownerNamed
        ? (intent.deviceName as string)
        : overrideName !== ''
          ? overrideName
          : (intent?.deviceName ?? '');
      // SECURITY: the role is a privilege boundary the admin fixes at
      // /v1/pair/initiate (which ALWAYS captures a role, defaulting to 'rich').
      // The completing device must NOT pick its own role — otherwise a code
      // minted as 'rich'/'cli' could be completed as 'agent' (privilege
      // escalation). The initiate-time role is authoritative; any client-sent
      // `role` on /complete is ignored. The 'rich' fallback only covers a
      // null/expired intent, which completePairing rejects anyway. (device_name
      // is just a label, so an override there stays allowed above.)
      const roleRaw = normaliseRole(intent?.role ?? 'rich');
      // Like role, the agent_scope is authoritative from initiate — a completing
      // device can never pick its own scope (a `runner` code can't self-upgrade
      // to `coding`). Any client-sent scope on /complete is ignored, with one
      // exception that only narrows: `narrow_scope: "dot"` asks for the
      // allowlist scope (HOSTED_DINA §3.2), the narrowest there is, for an
      // agent code. The ChatGPT bridge asks for it on every link, so the keys
      // a shared front door holds can do little whatever code the owner made.
      const narrowToDot = body.narrow_scope === 'dot';
      if (body.narrow_scope !== undefined && !narrowToDot) {
        return { status: 400, body: { error: 'narrow_scope may only be dot' } };
      }
      if (narrowToDot && intent !== null && intent.role !== 'agent') {
        return { status: 400, body: { error: 'narrow_scope applies to agent codes only' } };
      }
      // Only a true narrowing: `dot` reaches a subset of what `coding` does,
      // but routes a `runner` or `node` device may not (PeerLens, drafts), so
      // those codes are refused rather than "narrowed" into more authority.
      if (narrowToDot && intent !== null && intent.scope !== 'coding' && intent.scope !== 'dot') {
        return {
          status: 400,
          body: { error: 'narrow_scope needs a code made for a coding agent or ChatGPT' },
        };
      }
      const scope = narrowToDot ? 'dot' : intent?.scope;

      // If the intent exists but the admin didn't capture a device_name
      // AND the agent didn't supply one, reject BEFORE calling
      // completePairing — otherwise we'd waste a burn attempt on a
      // shape error.
      if (intent !== null && deviceName === '') {
        return {
          status: 400,
          body: { error: 'device_name was not captured at initiate and no override supplied' },
        };
      }
      if (!COMPLETE_ROLES.has(roleRaw)) {
        return {
          status: 400,
          body: { error: `role must be one of: ${[...COMPLETE_ROLES].join(', ')}` },
        };
      }

      let result: ReturnType<typeof completePairing>;
      try {
        result = completePairing(
          code,
          // `completePairing` validates the code first; if invalid,
          // this name value is never used. Pass a benign placeholder
          // so we don't fail an earlier layer's `name !== ''` guard
          // in the unknown-code path.
          deviceName !== '' ? deviceName : 'unknown',
          publicKeyMultibase,
          roleRaw as DeviceRole,
          scope,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // `isCodeValid` returns false for invalid / expired / burned
        // / used codes — the ceremony module has already recorded the
        // failed attempt before throwing. Surface as 400 so the agent
        // sees a clean client error rather than 500.
        return { status: 400, body: { error: msg } };
      }
      // P2.10: durable-first — `completePairing` registers the device in memory
      // and writes SQL fire-and-forget. Await an explicit durable write before
      // reporting success so a paired device survives a restart; a genuine
      // persistence failure returns 503 rather than a false 201.
      try {
        await persistDeviceDurable(result.deviceId);
      } catch (err) {
        // MT-2026-05-28-E-BUG2: do NOT leak the underlying error into the
        // response body — `${err.message}` can carry the ORM name
        // (op-sqlite), table + column names, and the SQL constraint
        // shape, all of which let an external probe fingerprint storage
        // internals. Mint an uncorrelated short diag id, log the raw
        // detail server-side only, return a generic 503 to the caller.
        const diagId = bytesToHex(randomBytes(4));
        const msg = err instanceof Error ? err.message : String(err);

        console.error(`[pair] device persistence failed (diag=${diagId}): ${msg}`);
        // Round-9 #10 + round-10 #20: roll back the in-memory + auth
        // registration that `completePairing` performed. Without this the caller
        // sees a 503 while the just-added device key can still AUTHENTICATE until
        // the next restart. Use the DURABLE revoke (awaited) — the legacy
        // `revokeDevice` fire-and-forgot its SQL revoke, so a partial persist
        // could leave an active row behind. `revokeDeviceDurable` cuts in-memory
        // + auth access synchronously first, then awaits the SQL revoke.
        // PLG-27 #2: only restore the single-use code once the rollback is
        // CONFIRMED DURABLE. `revokeDeviceDurable` fails closed to `durable:false`
        // on a SQL fault (it never throws for a persistence failure), and the
        // same fault that failed `persistDeviceDurable` above can leave the
        // device row written but un-revoked. Restoring the code unconditionally
        // then lets a SECOND device pair with it while the first stays active in
        // SQL (rehydrated as trusted on restart) — a double-grant. So: restore
        // the code only when the rollback durably landed; otherwise burn it and
        // the user restarts pairing (device access is cut in-memory either way).
        let rolledBackDurably = false;
        try {
          rolledBackDurably = (await revokeDeviceDurable(result.deviceId)).durable;
        } catch {
          rolledBackDurably = false; // best-effort — the 503 already reflects failure
        }
        // Round-16 #3: a durable-persistence failure is a retryable SERVER error,
        // not a code guess — restore the single-use code so the user can retry
        // the same code instead of restarting pairing (only when the device was
        // durably rolled back, so this can't resurrect authority — PLG-27 #2).
        if (rolledBackDurably) {
          restorePairingCode(code);
        }
        return {
          status: 503,
          body: { error: 'pairing: server error', diag_id: diagId },
        };
      }

      // Every owner-controlled coding agent has an explicit policy from its
      // first successful pairing. A missing policy means Full Supervision, so
      // silently omitting this write would make new installs behave unlike the
      // documented Standard default. If the policy cannot be made durable,
      // revoke the just-paired device before reporting failure.
      let gatingProfile: string | undefined;
      if (roleRaw === 'agent' && scope === 'coding') {
        try {
          const pairedDevice = getDevice(result.deviceId);
          if (pairedDevice === null)
            throw new Error('paired device disappeared before policy setup');
          gatingProfile = ensureDefaultAgentGatingPolicy(pairedDevice.did, result.nodeDID).profile;
        } catch (err) {
          const diagId = bytesToHex(randomBytes(4));
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[pair] default agent policy failed (diag=${diagId}): ${msg}`);
          let rolledBackDurably = false;
          try {
            rolledBackDurably = (await revokeDeviceDurable(result.deviceId)).durable;
          } catch {
            rolledBackDurably = false;
          }
          if (rolledBackDurably) restorePairingCode(code);
          return {
            status: 503,
            body: { error: 'pairing: policy setup failed', diag_id: diagId },
          };
        }
      }
      // REAL_LIFE_FIXES_2 §7.2: the standard personas the owner ticked at
      // initiate become standing read grants for this agent.
      const pairedAfter = getDevice(result.deviceId);
      if (result.standardPersonas !== undefined) {
        if (pairedAfter !== null && pairedAfter.role === 'agent') {
          for (const persona of result.standardPersonas)
            grantStandingAccess(pairedAfter.did, persona, result.deviceId);
        }
      }
      // PQC Phase 1 & 2: register the device's X-Wing encryption key and/or
      // ML-DSA-65 signing key (if supplied) and return the Home Node's active
      // PQ keys in the signed RPC response.
      if (xwingPubB64 !== '' && pairedAfter !== null) {
        await registerDevicePqKey(pairedAfter.did, xwingPubB64, xwingKeyId);
      }
      if (mldsa65PubB64 !== '' && pairedAfter !== null) {
        await registerDevicePqSigningKey(pairedAfter.did, mldsa65PubB64, mldsa65KeyId);
      }
      const activeNodeXWing = getActiveNodeXWingKey();
      const activeNodeMlDsa65 = getActiveNodeMlDsa65Key();
      return {
        status: 201,
        body: {
          device_id: result.deviceId,
          node_did: result.nodeDID,
          device_name: deviceName,
          role: roleRaw,
          ...(scope !== undefined ? { scope } : {}),
          ...(gatingProfile !== undefined ? { gating_profile: gatingProfile } : {}),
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
    },
    { auth: 'public' },
  );
}
