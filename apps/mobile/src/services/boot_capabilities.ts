/**
 * Boot capability composer — assembles `BootServiceInputs` from live app
 * state (persisted DID, keychain BYOK key, role preference, open identity
 * DB). The Expo layout calls `buildBootInputs()` once after unlock;
 * whatever is ready at that moment is forwarded to `bootAppNode` and
 * everything else surfaces as a `BootDegradation` the banner renders.
 *
 * The composer is intentionally side-effect-light: it only reads from
 * keychain / Core globals / module-level getters, never writes. That way
 * re-running it on identity change or role change yields a deterministic
 * result, and the useNodeBootstrap lifecycle never sees a half-mutated
 * world.
 *
 * What this helper fixes (review findings #3, #4, #5, #6, #7, #8, #18):
 *   #3 — loads a persisted DID from `identity_record` before deriving
 *        did:key; a did:plc persisted by onboarding takes effect on
 *        next boot.
 *   #4 — reuses the open identity DatabaseAdapter (if persistence was
 *        initialised pre-boot) so workflow + service config persist.
 *   #5 — builds the service-discovery tool registry + AISDK LLM provider so
 *        `/ask` runs the multi-turn agentic loop when a BYOK key is set.
 *   #6 — supplies a real AppView client by default; demo mode can
 *        still seed an AppViewStub for the service-discovery walkthrough.
 *   #7 — MsgBox stays unconfigured by design in the demo build (there's
 *        no relay to connect to); the degradation remains, but the
 *        INPUT shape the caller provides is explicit, not forgotten.
 *   #8 — pulls role from the persisted preference so the Service
 *        Sharing screen can flip to provider / both.
 *   #18 — the AppView stub from #6 uses `demoServiceProfile()` so the
 *         service-discovery demo is actually runnable from the current app shell.
 */

import {
  AppViewClient,
  PDSAccountClient,
  PDSPublisher,
  createGeminiEmbeddingProvider,
  installNameLexicon,
  makeTier1CapabilityRunner,
  executeToolSearch,
  NameLexicon,
} from '@dina/brain';
import {
  type AgenticAskHandlerOptions,
  type AskCoordinator,
  type AskCoordinatorCoreClient,
  type createDelegateToAgentTool,
  type createFindPreferredProviderTool,
  type createQueryServiceTool,
  type ToolRegistry,
} from '@dina/brain';
import {
  LLMRouter,
  RoutedLLMProvider,
  createGeminiClassifier,
  installApprovalInboxBridge,
  registerPersonaSelector,
  resetPersonaSelector,
  setReviewDraftStarter,
  type ProviderName,
} from '@dina/brain/runtime';
import {
  EtaQueryParamsSchema,
  EtaQueryResultSchema,
  capabilitySchemaHash,
  getCapability,
  deriveDIDKey,
  getApprovalManager,
  getPublicKey,
  getServiceConfig,
  type IdentityKeypair,
  AppViewServiceResolver,
  addContactIfNotExists,
  getPeopleRepository,
  hydrateContactDirectory,
  listPersonas,
  reconcileDefaultAgentGatingPolicies,
  migrateStandardPersonaGrants,
  revokeGrantsOnPersonaDelete,
  setOutboxRedeliverFn,
  setPluginDeviceVerifier,
  setRepoProofVerifier,
  setUcpPolicySocket,
  startAbandonedInstallSweeper,
  startOutboxDrainer,
  storeItem,
  type DrainerHandle,
  browseRecent,
  buildSignedPqcEncryptionKeyRecord,
  buildSignedPqcSigningKeyRecord,
  getActiveNodeMlDsa65Key,
  getActiveNodeXWingKey,
  hydrateDevicePqKeys,
  hydratePeerPqKeys,
  hydratePeerPqSigningKeys,
} from '@dina/core';
import { listActiveDevices, revokePluginDeviceForTeardown } from '@dina/core/devices';
import { DIDResolver, hydrateDeviceRegistry, getDeviceByDID } from '@dina/core/runtime';
import { makeSendD2D, makeOutboxRedeliver } from '@dina/home-node';
import { buildHomeNodeAskRuntime } from '@dina/home-node/ask-runtime';
import {
  PQC_ENCRYPTION_KEY_COLLECTION,
  PQC_ENCRYPTION_KEY_RKEY,
  PQC_SIGNING_KEY_COLLECTION,
  PQC_SIGNING_KEY_RKEY,
} from '@dina/protocol';

import { loadActiveProvider } from '../ai/active_provider';
import { registerAgenticRouter, peekAgenticRouter, resetAgenticRouter } from '../ai/agentic_swap';
import { loadModelOverrides } from '../ai/model_overrides';
import {
  createDecisionBackend,
  createLLMProvider,
  getConfiguredProviders,
  getApiKey,
} from '../ai/provider';
import { startReviewDraft } from '../peerlens/review_draft';
import { getIdentityAdapter } from '../storage/init';

import { isAppActive, subscribeAppActive } from './app_active';
import { AppViewStub, demoServiceProfile } from './appview_stub';
import { MOBILE_PERSONA_DESCRIPTIONS, type BootServiceInputs } from './boot_service';
import { mobileHostedEndpoints } from './hosted_endpoints';
import { loadPersistedDid } from './identity_record';
import { loadIdentitySeeds, loadOrGenerateSeeds } from './identity_store';
import { loadInfraPreferences, resolveServicesAppViewURL } from './infra_preferences';
import { makeResolveSender, makeWSFactory, resolveMsgBoxURL } from './msgbox_wiring';
import { wireNameDetector } from './name_detector_wiring';
import {
  getMobilePolicySocket,
  kickUcpGuard,
  ucpRunning,
  wireMobilePolicySocket,
} from './net_socket_wiring';
import { makeMobileRepoProofVerifier } from './repo_proof_wiring';
import { loadRolePreference } from './role_preference';
import { loadWrappedSeed } from './wrapped_seed_store';

import type { NodeRole } from './bootstrap';
import type { ProviderType } from '../ai/provider';
import type { ServiceConfig } from '@dina/protocol';

/**
 * Durable-outbox drainer handle (issues.txt §1). Held at module scope so a
 * re-boot (dev hot-reload, re-unlock) stops the previous interval before
 * starting a fresh one — otherwise duplicate drainers would pile up and
 * race to claim the same rows.
 */
let outboxDrainer: DrainerHandle | null = null;
function restartOutboxDrainer(): void {
  outboxDrainer?.stop();
  outboxDrainer = startOutboxDrainer();
}

/**
 * Abandoned plugin-install sweeper (PLUGIN_ARCHITECTURE §15.3): a pending
 * install the owner walked away from expires, and the runner device paired to
 * it is revoked. Same module-scope restart guard as the drainer.
 */
let abandonedInstallSweeper: { stop: () => void } | null = null;
function restartAbandonedInstallSweeper(): void {
  abandonedInstallSweeper?.stop();
  abandonedInstallSweeper = startAbandonedInstallSweeper({
    revokeDevice: revokePluginDeviceForTeardown,
    onError: (err) =>
      console.warn(
        '[boot] abandoned plugin-install sweep failed',
        err instanceof Error ? err.message : String(err),
      ),
  });
}

/**
 * Dev-only seed: EXPO_PUBLIC_DINA_DEV_CONTACT=`did:method:id|Display Name`.
 * Pipe-separated so the pipe isn't valid inside a DID. No-op when unset
 * or the format is malformed. Uses `addContactIfNotExists` so a contact
 * persisted from a previous run (SQL UNIQUE on `contacts.did`) doesn't
 * bubble up as an "uncaught in promise" op-sqlite error — the helper
 * returns `{ created: false }` instead of throwing. When the row
 * already exists we still call `addEgressGateContact` / `addKnownContact`
 * via addContactIfNotExists's internal sync path — see the directory
 * module.
 */
function seedDevContact(): void {
  const raw = process.env.EXPO_PUBLIC_DINA_DEV_CONTACT ?? '';
  if (raw === '') return;
  const [didStr, name] = raw.split('|');
  if (didStr === undefined || !didStr.startsWith('did:')) return;
  try {
    addContactIfNotExists(didStr, name?.trim() || 'Dev Peer', 'verified');
  } catch {
    /* malformed params — silent */
  }
}

/**
 * Parse `EXPO_PUBLIC_DINA_ROLE` into a NodeRole. Accepts the three valid
 * values; anything else returns undefined so the caller falls through to
 * the persisted role preference.
 */
function parseRoleEnv(raw: string | undefined): NodeRole | undefined {
  if (raw === 'requester' || raw === 'provider' || raw === 'both') return raw;
  return undefined;
}

/**
 * Build an `initialServiceConfig` from `EXPO_PUBLIC_DINA_PROVIDER_CAPABILITY`
 * (currently only `eta_query` is recognised — extend by name as more
 * capabilities ship). Returns undefined when the env var is unset, in which
 * case the node boots invisible (no profile published).
 *
 * `responsePolicy` defaults to `auto` — inbound queries become delegation
 * tasks immediately, ready for the paired dina-agent to claim. Set
 * `EXPO_PUBLIC_DINA_PROVIDER_REVIEW=1` to flip to operator-review mode.
 */
/**
 * Construct a `PDSPublisher` for the provider node. Resolution priority:
 *   1. persisted preference (Service Sharing UI / first-run gate),
 *   2. EXPO_PUBLIC_DINA_PDS_* env vars (bench / CI),
 *   3. built-in defaults (`https://test-pds.dinakernel.com`).
 *
 * Behavior:
 *   - Onboarding (`provisionIdentity`) creates the PDS account and
 *     persists `pdsHandle` + `pdsPassword` to keychain. By the time
 *     boot runs, the account already exists.
 *   - Boot just calls `createSession` to obtain JWTs. No
 *     `createAccount` fallback — that path was only needed under the
 *     old "mobile mints DID directly, hopes PDS will adopt it" flow,
 *     which the PDS-first onboarding replaced. If `createSession`
 *     fails we surface the error and degrade to `publisher.stub`,
 *     which is the right signal: the operator should re-onboard or
 *     fix the PDS pref rather than have boot silently mint a second
 *     identity.
 *
 * Returns undefined on any failure (handle/password missing, network,
 * auth) — boot continues with `publisher.stub` degradation rather
 * than failing outright.
 */
async function tryBuildPdsPublisher(
  _did: string,
  infra: {
    pdsUrl: string | null;
    pdsHandle: string | null;
    pdsPassword: string | null;
    pdsEmail: string | null;
  },
  opts: { validateSession?: boolean } = {},
): Promise<{ publisher: PDSPublisher | undefined; sessionReachable: boolean }> {
  const pdsUrl =
    infra.pdsUrl ?? process.env.EXPO_PUBLIC_DINA_PDS_URL ?? 'https://test-pds.dinakernel.com';
  const handle = infra.pdsHandle ?? process.env.EXPO_PUBLIC_DINA_PDS_HANDLE ?? '';
  const password = infra.pdsPassword ?? process.env.EXPO_PUBLIC_DINA_PDS_PASSWORD ?? '';
  if (handle === '' || password === '') return { publisher: undefined, sessionReachable: false };
  const publisher = new PDSPublisher({ pdsUrl, handle, password });
  // Provider boot eagerly validates the session so an unreachable PDS
  // degrades to `publisher.stub` immediately. The review-publish path
  // (used by ALL roles) builds lazily — `PDSPublisher` opens a session on
  // first write — so boot stays offline-safe and fast for non-providers.
  if (opts.validateSession !== false) {
    const account = new PDSAccountClient({ pdsUrl });
    try {
      await account.createSession({ identifier: handle, password });
    } catch (err) {
      console.error(
        '[dina:boot] PDS createSession failed — re-onboard or check infra prefs',
        (err as Error).message,
      );
      // Keep the lazy publisher so the review-publish drainer can still retry
      // once the PDS recovers; flag the session unreachable so the provider
      // `publisher.stub` degradation surfaces SEPARATELY (it no longer nulls
      // the publisher the review path depends on).
      return { publisher, sessionReachable: false };
    }
  }
  return { publisher, sessionReachable: true };
}

function buildEnvServiceConfig(): ServiceConfig | undefined {
  const cap = process.env.EXPO_PUBLIC_DINA_PROVIDER_CAPABILITY ?? '';
  if (cap === '') return undefined;
  const policy: 'auto' | 'review' =
    process.env.EXPO_PUBLIC_DINA_PROVIDER_REVIEW === '1' ? 'review' : 'auto';
  const name = process.env.EXPO_PUBLIC_DINA_PROVIDER_NAME ?? 'Service Provider';
  // Service-level description shown in AppView listings — the operator
  // gets to set this freely (e.g. "SF Transit Authority Live"). It is
  // NOT the per-capability description that goes into the canonical
  // schema_hash (see below).
  const serviceDescription =
    process.env.EXPO_PUBLIC_DINA_PROVIDER_DESCRIPTION ??
    'Demo transit-ETA provider — answers `eta_query` via paired dina-agent.';

  if (cap === 'eta_query') {
    // Per-capability description MUST be the canonical text from the
    // registry — anything else changes the schema_hash and breaks
    // cross-stack interop with main-dina + the Go core
    // (`core/test/canonical_hash_test.go`). MT-24-I2.
    const capabilityDef = getCapability('eta_query');
    const capabilityDescription =
      capabilityDef?.description ?? 'Query estimated time of arrival for a transit service.';
    const schemaHash = capabilitySchemaHash({
      params: EtaQueryParamsSchema,
      result: EtaQueryResultSchema,
      description: capabilityDescription,
    });
    return {
      isDiscoverable: true,
      // Catalog-valid: explicit discoverability + status + per-capability
      // category so this env/demo config satisfies validateServiceListing (it's
      // written via the structural-only setter, but must still be a valid
      // catalog listing so its published record carries a category and a
      // re-save through the route passes).
      discoverability: 'public',
      status: 'active',
      name,
      description: serviceDescription,
      capabilities: {
        eta_query: {
          mcpServer: 'transit',
          mcpTool: 'get_eta',
          responsePolicy: policy,
          category: 'transit',
          schemaHash,
        },
      },
      capabilitySchemas: {
        eta_query: {
          params: EtaQueryParamsSchema,
          result: EtaQueryResultSchema,
          schemaHash,
          description: capabilityDescription,
          defaultTtlSeconds: 60,
        },
      },
      ...(buildEnvServiceArea() !== undefined ? { serviceArea: buildEnvServiceArea() } : {}),
    };
  }
  return undefined;
}

/**
 * Optional `serviceArea` from env. All three vars must be set; we don't
 * hardcode a default location because the demo's SF coords would falsely
 * advertise every unconfigured provider as serving San Francisco.
 */
function buildEnvServiceArea(): { lat: number; lng: number; radiusKm: number } | undefined {
  const lat = process.env.EXPO_PUBLIC_DINA_PROVIDER_LAT;
  const lng = process.env.EXPO_PUBLIC_DINA_PROVIDER_LNG;
  const radius = process.env.EXPO_PUBLIC_DINA_PROVIDER_RADIUS_KM;
  if (lat === undefined || lng === undefined || radius === undefined) return undefined;
  const latN = Number(lat);
  const lngN = Number(lng);
  const radiusN = Number(radius);
  if (!Number.isFinite(latN) || !Number.isFinite(lngN) || !Number.isFinite(radiusN)) {
    return undefined;
  }
  return { lat: latN, lng: lngN, radiusKm: radiusN };
}

export interface BuiltBootInputs extends BootServiceInputs {
  // Identity fields become required after composition — the caller no
  // longer needs to supply them separately.
  did: string;
  signingKeypair: IdentityKeypair;
}

export interface BuildBootInputsOptions {
  /**
   * Override the active BYOK provider. When omitted the helper reads
   * `loadActiveProvider()` (the durable Settings-side selection) and
   * falls back to the first keychain-ordered configured provider only
   * if nothing was persisted. Tests pass `'none'` to opt out entirely.
   */
  activeProvider?: ProviderType | 'none';
  /**
   * Override the persisted role preference. Tests use this to exercise
   * provider-side code paths deterministically.
   */
  roleOverride?: NodeRole;
  /**
   * Override the persisted DID. Tests or onboarding screens use this
   * to inject a known did:plc without touching keychain state.
   */
  didOverride?: string;
  /**
   * Supply a pre-built AppView client. When omitted the helper either
   * returns an `AppViewStub` seeded with the service-discovery demo profile (when
   * `demoMode` is true), or constructs a real hosted AppView client
   * from the shared endpoint resolver. The shipped app no longer
   * silently boots against fake discovery data (findings #1, #15).
   */
  appViewClient?: BootServiceInputs['appViewClient'];
  /**
   * Enable demo-mode affordances: Bus 42 AppView seeding, demo-friendly
   * role/identity fallbacks. Off by default so a production install
   * never picks up demo state by accident. The Expo entrypoint flips
   * this on only when `process.env.EXPO_PUBLIC_DINA_DEMO === '1'`.
   */
  demoMode?: boolean;
  /** Additional logger sink — layered on top of the default. */
  logger?: BootServiceInputs['logger'];
}

/**
 * Compose a full `BootServiceInputs` bundle from the current app state.
 * Safe to call once per boot; safe to re-call on identity / role change.
 */
export async function buildBootInputs(
  options: BuildBootInputsOptions = {},
): Promise<BuiltBootInputs> {
  const { did, signingKeypair } = await resolveIdentity(options.didOverride);
  // The names Brain hides from a cloud model (docs/PII_ARCHITECTURE_V2.md §5),
  // read from the in-process Core once the node is up. Before that a fetch
  // fails and the next model call tries again.
  installNameLexicon(
    new NameLexicon({
      fetch: async (known) => {
        // Required when called, not imported: useNodeBootstrap imports this
        // module. A dynamic `import()` here made Metro fetch a separate chunk
        // by URL, which fails in a `--no-dev` bundle ("Unable to determine
        // the production URL…"), so every model call was refused.
        type Bootstrap = typeof import('../hooks/useNodeBootstrap');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const bootstrap = require('../hooks/useNodeBootstrap') as Bootstrap;
        const node = bootstrap.getBootedNode();
        if (node === null) throw new Error('node not booted');
        return node.coreClient.piiNames(known);
      },
      onDegraded: (reason) =>
        console.warn('[pii] names unavailable; refusing model calls until Core answers', reason),
    }),
  );
  // Names of people Dina does not know, found on the device (§7); iPhone only.
  wireNameDetector();
  // Role priority: explicit caller > EXPO_PUBLIC_DINA_ROLE env > persisted preference.
  // The env override lets bench builds run as `provider` / `both` without
  // tapping through the Service Sharing UI.
  const envRole = parseRoleEnv(process.env.EXPO_PUBLIC_DINA_ROLE);
  const role = options.roleOverride ?? envRole ?? (await loadRolePreference());

  // Restore persisted contacts from SQL so a restart doesn't silently
  // drop every peer. hydrateContactDirectory also mirrors into the
  // D2D egress gate + trust classifier so the `/chat/[did]` send path
  // accepts them on first tap (no re-add required across sessions).
  // Safe when no SQL repo is wired (returns 0).
  hydrateContactDirectory();

  // Same pattern, applied to paired devices. The auth role resolver
  // reads `getDeviceByDID(did)?.role` from the in-memory Map; that
  // Map is JS-side state and resets every Metro reload. SQL persists
  // the row (write-through in `registerDevice`), but without this
  // rehydrate the resolver returns null on the next boot, the paired
  // OpenClaw agent's DID gets `device` callerType instead of `agent`,
  // and every `/v1/workflow/tasks/claim` 403s. Lives here (not behind
  // `initializePersistence`'s first-boot gate) because Metro reloads
  // skip that gate but always re-run `buildBootInputs`.
  await hydrateDeviceRegistry();
  await hydrateDevicePqKeys();
  await hydratePeerPqKeys();
  await hydratePeerPqSigningKeys();
  const policies = reconcileDefaultAgentGatingPolicies(did, listActiveDevices());
  // REAL_LIFE_FIXES_2 §7.2: standard personas now need a grant; existing
  // agent pairings keep theirs as audited, revocable standing grants.
  revokeGrantsOnPersonaDelete();
  await migrateStandardPersonaGrants(listActiveDevices());
  // REAL_LIFE_FIXES_2 §4.4: finish any forget a restart interrupted.
  // Forgets, purchases, standing replies and budgets a crash cut short are
  // recovered in bootstrap.ts, once the workflow service is installed.
  if (policies.failed > 0) {
    // Fail-safe behavior remains Full Supervision; never include agent DIDs in logs.
    console.warn(`[boot] ${policies.failed} coding-agent profile(s) could not be reconciled`);
  }

  // PLG-29 #7: a runner plugin can only activate on a device that is a REAL,
  // unrevoked, role='plugin' registry entry. `install_service` can't import the
  // device registry (cycle), so the verifier is WIRED here at boot, next to the
  // device-role resolver. Fail-closed: an unwired verifier blocks every runner
  // activation, so this MUST run whenever a runner install can be confirmed.
  setPluginDeviceVerifier((did) => {
    const device = getDeviceByDID(did);
    return device !== null && !device.revoked && device.role === 'plugin';
  });
  restartAbandonedInstallSweeper();
  // §5.C1-mobile: the repo-proof verifier — the shared chain over the audited
  // AT-Protocol stack (`@dina/net-expo/repo_proof`), wired only after it has
  // verified a fixture repo ON THIS DEVICE (self-check). Without it
  // `beginInstall` fails closed and the Plugins door stays shut and says so.
  setRepoProofVerifier(await makeMobileRepoProofVerifier());
  // UCP plan §3.4 (U6): the pinned policy socket, wired only after its
  // offline self-check passes on this device, and installed as UCP's socket
  // (ucpFetch). A phone whose socket fails the check makes no UCP calls.
  await wireMobilePolicySocket();
  setUcpPolicySocket(getMobilePolicySocket());
  // §3.5, §3.11, §3.16: the buyer profile, merchant search and its guard start once the
  // node is up (useNodeBootstrap), not here: a boot that fails or is dropped starts nothing.

  // Dev-only contact seed: when EXPO_PUBLIC_DINA_DEV_CONTACT is set,
  // pre-populate the in-memory directory at boot so end-to-end smoke
  // runs don't depend on clean keyboard input through the Add Contact
  // form. Format: `did:plc:...:DisplayName` (single colon-separated
  // pair). Off in production because the env var is bundle-time only.
  seedDevContact();
  // Infra URLs — priority: persisted preference > env var > hosted default.
  // The Service Sharing UI writes the preference; env var is a fallback
  // for bench builds and CI. The cleanup branch removed the
  // "undefined when nothing configured" fallback in favour of always
  // defaulting to the hosted test AppView so trust UI and node runtime
  // share one client.
  const infra = await loadInfraPreferences();
  const appViewURLOverride = infra.appViewURL ?? process.env.EXPO_PUBLIC_DINA_APPVIEW_URL ?? '';
  // Service discovery may use a separate AppView (e.g. a community
  // registry). Falls back to the PeerLens AppView when unset.
  const servicesAppViewURLOverride =
    resolveServicesAppViewURL(infra) ?? process.env.EXPO_PUBLIC_DINA_APPVIEW_URL ?? '';

  // AppView client priority:
  //   1. explicit caller-supplied (tests / programmatic boots),
  //   2. resolved AppView URL override (preference or env) → real AppViewClient,
  //   3. demoMode → in-memory stub seeded with the bus42demo profile,
  //   4. hosted default (real test/release AppView via @dina/home-node).
  const appViewClient =
    options.appViewClient ??
    (appViewURLOverride !== ''
      ? new AppViewClient({ appViewURL: appViewURLOverride })
      : options.demoMode === true
        ? demoAppView()
        : defaultAppView());
  const databaseAdapter = getIdentityAdapter() ?? undefined;

  const agenticAskBundle = await tryBuildAgenticAsk({
    activeProvider: options.activeProvider,
    appViewClient,
    logger: options.logger,
    // Owner DID — wired into the per-ask persona_guard so the chat
    // tab stays gate-free while external dina-agents get the
    // sensitive/locked tier prompt (dina_details.md §13.4 + the
    // `feedback_user_vs_agent_persona_access` policy).
    ownerDid: did,
  });

  // Pattern A wins over the simpler agenticAsk path when we have a
  // pipeline in hand: the pipeline exposes `buildToolsForAsk` (wired
  // via `tryBuildAgenticAsk` below), so we can construct an
  // `AskCoordinator` and ride the full suspend/resume chain.
  // `agenticAsk` is left undefined when `askCoordinator` is set —
  // bootstrap.ts routes coordinator-first.
  const agenticAsk: BootServiceInputs['agenticAsk'] =
    agenticAskBundle !== undefined && agenticAskBundle.askCoordinator === undefined
      ? {
          provider: agenticAskBundle.provider,
          tools: agenticAskBundle.tools,
          options: agenticAskBundle.handlerOptions,
        }
      : undefined;
  const askCoordinator: BootServiceInputs['askCoordinator'] =
    agenticAskBundle?.askCoordinator !== undefined
      ? {
          coordinator: agenticAskBundle.askCoordinator,
          requesterDid: did,
        }
      : undefined;

  // LLM-backed persona classifier — byte-parity with Python's staging
  // pipeline. When a provider is configured, the drain routes
  // `/remember` items through the SAME `LLMRouter` the agentic `/ask`
  // handler uses — just bound to `taskType: 'classify'` so the router
  // picks the `lite` tier per-call. That gives us: PII scrub → cloud
  // consent gate → lite-tier model → `PERSONA_CLASSIFY` prompt → vault
  // write, end-to-end. Without a provider we reset the selector so
  // the drain falls back to keyword `classifyPersonas`.
  if (agenticAskBundle !== undefined) {
    const classifierProvider = new RoutedLLMProvider({
      router: agenticAskBundle.router,
      taskType: 'classify',
      label: 'routed:classify',
    });
    registerPersonaSelector(createGeminiClassifier(classifierProvider));
  } else {
    resetPersonaSelector();
    // Also drop any PREVIOUS boot's agentic router: the Tier 1 capability
    // runner resolves its LLM per execution via peekAgenticRouter(), so a
    // stale registration would keep answering external service queries
    // with a deleted/rotated key after a re-boot with no provider.
    resetAgenticRouter();
  }

  // GAP-RT-02: wire the staging drain's topic-touch + preference
  // binder by default whenever we have an LLM provider in hand.
  // Reuses the same provider instance the agentic-ask bundle built, so
  // production ingest goes through TopicExtractor + PreferenceExtractor
  // → core.memoryTouch / updateContact out of the box. Without this,
  // every default Expo boot silently records a `staging.no_enrichment`
  // degradation and runs without the pipeline — the review path
  // this commit addresses.
  //
  // NOTE: source the LLM from `agenticAskBundle.provider`, NOT
  // `agenticAsk?.provider`. `agenticAsk` is deliberately left `undefined`
  // whenever the Pattern-A `askCoordinator` is present (the production /
  // dev path), so `agenticAsk?.provider` would be `undefined` and the
  // staging drain would silently lose its LLM — no rememberRuntime
  // (auto-reminders dead), no topic extraction, no LLM preference
  // binding — with NO degradation logged (boot_service only records
  // `no_remember_runtime` on a *throw*, not on a missing llm). The
  // bundle's `provider` is built whenever any provider is configured,
  // independent of the coordinator-vs-simple ask wiring.
  //
  // When no provider is wired (`activeProvider === 'none'` or the
  // adapter couldn't construct one) the bundle is `undefined`, so this
  // falls to `llm: undefined` — the regex-based preference binder still
  // runs on its own. That's a deliberate "reduced mode" rather than a
  // full disable — preference binding is LLM-free, and the topic
  // extractor degrades to a no-op (see staging_enrichment.ts).
  const stagingEnrichment: BootServiceInputs['stagingEnrichment'] = {
    llm: resolveStagingEnrichmentLLM(agenticAskBundle),
  };

  // MsgBox transport — wire the shared Dina relay so outbound D2D
  // actually reaches a peer (issue #1). Without `sendD2D`, `wsFactory`,
  // and `resolveSender`, boot records `transport.sendd2d.noop` +
  // `transport.msgbox.missing` degradations and every send goes to
  // /dev/null. All three share one relay session so peer messages
  // travel the same path as service-query traffic.
  const msgboxURL = resolveMsgBoxURL();
  const wsFactory = makeWSFactory();
  // Share one DIDResolver instance between resolveSender (inbound key
  // lookups) and sendD2D (outbound endpoint + pubkey lookups) so the
  // 10-minute cache on first fetch carries into subsequent sends —
  // every chat bubble would otherwise trigger a PLC round-trip.
  const didResolver = new DIDResolver();
  const resolveSender = makeResolveSender({
    selfDID: did,
    selfPublicKey: signingKeypair.publicKey,
    resolver: didResolver,
  });

  // Outbound D2D egress for the iOS app. Shares `makeSendD2D` with
  // the lite Core so the resolve → pick `#dina_signing` VM → seal →
  // sign → forward path lives in one module. The AppView resolver lets
  // cross-Dina `service.query` egress bypass the contact gate for
  // published service DIDs.
  //
  // Mirror the appViewClient priority so a CLEAN install can both DISCOVER and
  // SEND: an explicit override wins; demo mode skips the real resolver (it uses
  // the in-memory AppView stub); otherwise default to the SAME hosted AppView
  // search uses (`mobileHostedEndpoints().appViewBaseUrl`). Without
  // this default, search succeeded against hosted AppView but egress fell back
  // to contact-gating → a public provider's query was denied because the
  // provider isn't a contact.
  const providerServiceResolver =
    servicesAppViewURLOverride !== ''
      ? new AppViewServiceResolver({ appViewURL: servicesAppViewURLOverride })
      : options.demoMode === true
        ? undefined
        : new AppViewServiceResolver({
            appViewURL: mobileHostedEndpoints().appViewBaseUrl,
          });

  const sendD2D: BootServiceInputs['sendD2D'] = makeSendD2D({
    senderDID: did,
    senderPrivateKey: signingKeypair.privateKey,
    defaultMsgboxEndpoint: msgboxURL,
    resolver: didResolver,
    ...(providerServiceResolver !== undefined ? { providerServiceResolver } : {}),
  });

  // issues.txt §1 — wire the durable-outbox drainer's re-delivery function
  // from the same signing identity + resolver, then start the periodic
  // worker. The SQL repo + stale-row recovery are installed earlier in
  // storage init; the drainer no-ops until this re-delivery fn is set, so
  // wiring it here (after the identity is resolved) and starting the worker
  // immediately drains anything queued in a prior session. `makeOutboxRedeliver`
  // re-resolves the recipient's endpoint/key per attempt and re-seals.
  setOutboxRedeliverFn(
    makeOutboxRedeliver({
      senderDID: did,
      senderPrivateKey: signingKeypair.privateKey,
      defaultMsgboxEndpoint: msgboxURL,
      resolver: didResolver,
      ...(providerServiceResolver !== undefined ? { providerServiceResolver } : {}),
    }),
    did,
  );
  restartOutboxDrainer();

  // Provider-mode env overrides (only honoured when role is provider/both).
  // - EXPO_PUBLIC_DINA_HAS_PAIRED_AGENT=1 → declares an external dina-agent
  //   will claim delegation tasks via the workflow API. Suppresses the
  //   `execution.no_runner` degradation; mobile Brain still creates the
  //   delegation tasks but never executes them locally.
  // - EXPO_PUBLIC_DINA_PROVIDER_CAPABILITY (e.g. `eta_query`) seeds the
  //   ServiceConfig at boot so the node publishes a profile + accepts
  //   inbound `service.query` for that capability without manual UI setup.
  const hasPairedAgent =
    role === 'provider' || role === 'both'
      ? process.env.EXPO_PUBLIC_DINA_HAS_PAIRED_AGENT === '1'
      : undefined;
  const initialServiceConfig =
    role === 'provider' || role === 'both' ? buildEnvServiceConfig() : undefined;

  // PDS publisher — required for providers to publish their service profile
  // to AppView. Resolved from preference > env (PDS URL + handle + password).
  // The PDS account is created during onboarding (`provisionIdentity`); boot
  // just opens a session. Without a publisher, a provider node degrades to
  // `publisher.stub` and the profile never reaches AppView.
  // Build for ALL roles. Providers publish their service profile (eager
  // session validation so an unreachable PDS degrades to `publisher.stub`);
  // every node also needs it to publish PeerLens reviews (lazy — session on
  // first write). `bootstrap` only constructs a profile-publishing
  // `ServicePublisher` when `isProvider`, so a non-provider holding a
  // publisher does NOT auto-publish a service profile.
  const isProviderRole = role === 'provider' || role === 'both';
  const { publisher: pdsPublisher, sessionReachable: pdsSessionReachable } =
    await tryBuildPdsPublisher(did, infra, { validateSession: isProviderRole });

  // PQC Phase 1 & 2: best-effort publish this phone's signed X-Wing encryption
  // key and ML-DSA-65 signing key to its PDS so peers can upgrade to DPQ2 +
  // hybrid ML-DSA-65 without blocking mobile boot.
  if (pdsPublisher !== undefined && did.startsWith('did:plc:')) {
    const activeXWing = getActiveNodeXWingKey();
    if (activeXWing !== null) {
      const encRecord = buildSignedPqcEncryptionKeyRecord(
        did,
        activeXWing,
        signingKeypair.privateKey,
      );
      void pdsPublisher
        .putRecord(
          PQC_ENCRYPTION_KEY_COLLECTION,
          PQC_ENCRYPTION_KEY_RKEY,
          encRecord as unknown as Record<string, unknown>,
        )
        .catch(() => {
          /* best-effort: retries on next boot */
        });
    }
    const activeMlDsa65 = getActiveNodeMlDsa65Key();
    if (activeMlDsa65 !== null) {
      const sigRecord = buildSignedPqcSigningKeyRecord(
        did,
        activeMlDsa65,
        signingKeypair.privateKey,
      );
      void pdsPublisher
        .putRecord(
          PQC_SIGNING_KEY_COLLECTION,
          PQC_SIGNING_KEY_RKEY,
          sigRecord as unknown as Record<string, unknown>,
        )
        .catch(() => {
          /* best-effort: retries on next boot */
        });
    }
  }

  // Tier 1 prompt-provider execution plane (docs/SERVICE_PROVIDER_TIERS.md)
  // — ALWAYS wired, not demo-gated. The runner claims ONLY the reserved
  // 'dina.local' lane, so it coexists with a paired external dina-agent
  // (which claims its own runner_filter lanes) and is inert on nodes with
  // no instruction-backed capabilities. The LLM resolves PER EXECUTION
  // through the hot-swappable agentic router — a provider key added or
  // rotated in Settings after boot is picked up without a restart; with
  // no AI configured the task fails fast with a requester-visible error
  // instead of queuing to expiry.
  const localDelegationRunner = makeTier1CapabilityRunner({
    getLLM: () => {
      const router = peekAgenticRouter();
      if (router === null) return null;
      return new RoutedLLMProvider({ router, taskType: 'reason', label: 'routed:reason:tier1' });
    },
    readConfig: (rkey) => getServiceConfig(rkey),
    // WRITE seam — lets an APPROVED capability's instruction persist its
    // outcome to the provider's own vault (e.g. "record the booking so the
    // slot is no longer offered"). In-process here; appends a searchable note.
    vaultWriter: async (persona, fact) => {
      storeItem(persona, { type: 'note', summary: fact.summary, body: fact.body });
    },
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });

  return {
    did,
    signingKeypair,
    role,
    appViewClient,
    databaseAdapter,
    agenticAsk,
    askCoordinator,
    internalReasoning:
      agenticAskBundle === undefined ? undefined : { provider: agenticAskBundle.provider },
    stagingEnrichment,
    logger: options.logger,
    msgboxURL,
    wsFactory,
    resolveSender,
    sendD2D,
    hasPairedAgent,
    initialServiceConfig,
    localDelegationRunner,
    pdsPublisher,
    pdsSessionReachable,
    isAppActive,
    subscribeAppActive,
    // Round-5 #4: install the device-role resolver so `resolveCallerType` maps
    // a paired PLUGIN device to callerType 'plugin' and an AGENT device to
    // 'agent' — NOT the wider default 'device'. Without this, `createNode`
    // never calls `setDeviceRoleResolver`, the resolver stays null, and every
    // paired device (incl. a runner-plugin instance) inherits the broad device
    // surface — privilege escalation by default-case. Reads the in-memory Map
    // rehydrated above (getDeviceByDID), matching core_server.ts.
    deviceRoleResolver: (did: string) => getDeviceByDID(did)?.role ?? null,
    // Item C — device agent_scope resolver, matching core_server.ts, so a paired
    // agent/plugin's coding/runner scope is derived from the signed record.
    deviceScopeResolver: (did: string) => getDeviceByDID(did)?.scope ?? null,
  };
}

// ---------------------------------------------------------------------------
// Identity (issue #3)
// ---------------------------------------------------------------------------

async function resolveIdentity(
  didOverride: string | undefined,
): Promise<{ did: string; signingKeypair: IdentityKeypair }> {
  // With a vault on this phone the signing key comes from its master seed, and
  // unlock repairs a missing row. A random key here would be a new identity
  // nobody asked for, so boot fails and says so. Only a phone with no vault
  // (dev and test harnesses) generates.
  if ((await loadIdentitySeeds()) === null && (await loadWrappedSeed()) !== null) {
    throw new Error('The signing key for this vault is missing. Lock Dina and unlock it again.');
  }
  const seedsResult = await loadOrGenerateSeeds();
  const privateKey = seedsResult.seeds.signingSeed;
  const publicKey = getPublicKey(privateKey);
  const signingKeypair: IdentityKeypair = { privateKey, publicKey };

  if (didOverride !== undefined && didOverride !== '') {
    return { did: didOverride, signingKeypair };
  }

  const persisted = await loadPersistedDid();
  if (persisted !== null) {
    return { did: persisted, signingKeypair };
  }

  // Fallback: derive a did:key. `bootAppNode` still records the
  // identity.did_key degradation so the banner flags the missing
  // publishable identity.
  return { did: deriveDIDKey(publicKey), signingKeypair };
}

// ---------------------------------------------------------------------------
// AppView stub seeded with the demo profile (issues #6, #18)
// ---------------------------------------------------------------------------

function demoAppView(): AppViewStub {
  return new AppViewStub({
    profiles: [
      demoServiceProfile({
        // Pin the demo lat/lng so `search_provider_services` lat/lng ranking
        // returns a deterministic distance for the walk-through scenario.
        lat: 37.7749,
        lng: -122.4194,
      } as Parameters<typeof demoServiceProfile>[0]),
    ],
  });
}

function defaultAppView(): AppViewClient {
  return new AppViewClient({
    appViewURL: mobileHostedEndpoints().appViewBaseUrl,
  });
}

// ---------------------------------------------------------------------------
// Agentic /ask (issue #5)
// ---------------------------------------------------------------------------

/**
 * Bundle `tryBuildAgenticAsk` returns. `BootServiceInputs['agenticAsk']`
 * carries `{provider, tools, options?}` — we extend that internally so
 * the outer boot code can reuse the live `LLMRouter` to build the
 * persona classifier's `RoutedLLMProvider` (bound to
 * `taskType: 'classify'`). Keeping the router outside
 * `BootServiceInputs` keeps the boot-service surface stable; nothing
 * above this file needs it.
 */
interface AgenticAskBundle {
  provider: RoutedLLMProvider;
  tools: ToolRegistry;
  router: LLMRouter;
  /** Forwarded verbatim to `makeAgenticAskHandler` — carries the
   *  intent classifier (and, as we port them, guard scan + anti-Her
   *  hooks) so the production `/ask` path always gets the full
   *  Python-parity pipeline. */
  handlerOptions: Omit<AgenticAskHandlerOptions, 'provider' | 'tools'>;
  /**
   * Pattern A coordinator — produced when the pipeline was built with
   * a `coreClient` (which it always is in production today). Bootstrap
   * routes through this when set, falling back to the
   * `provider`+`tools` agenticAsk path only when undefined
   * (e.g. degraded boot where pipeline construction failed).
   */
  askCoordinator?: AskCoordinator;
}

/**
 * Resolve the LLM provider the staging drain's enrichment pipeline
 * (rememberRuntime → reminders / topic extraction / people-graph linking
 * / preference binding) should use.
 *
 * REGRESSION GUARD: this MUST be sourced from the agentic-ask *bundle*
 * (`AgenticAskBundle.provider`), NOT from `BootServiceInputs['agenticAsk']`.
 * The latter is deliberately left `undefined` whenever the Pattern-A
 * `askCoordinator` is present (the production / dev path — bootstrap routes
 * coordinator-first). Reading `agenticAsk?.provider` therefore returns
 * `undefined` exactly when the app is fully wired, silently disabling the
 * ENTIRE staging enrichment pipeline with NO degradation logged
 * (`bootAppNode` only records `no_remember_runtime` on a *throw*, not on a
 * missing llm). The bundle's `provider` is built whenever any provider is
 * configured, independent of the coordinator-vs-simple ask wiring, so it is
 * the correct source. Returns `undefined` only when no provider is
 * configured at all (reduced mode: regex preference binder, no-op topics).
 */
export function resolveStagingEnrichmentLLM(
  bundle: { provider: RoutedLLMProvider } | undefined,
): RoutedLLMProvider | undefined {
  return bundle?.provider;
}

/**
 * Resolve mobile-specific dependencies, then delegate to the shared
 * `buildAgenticAskPipeline`. This thin wrapper is the only difference
 * between mobile's composition and home-node-lite brain-server's — the
 * server version will resolve `provider` via env, `appViewClient` via
 * configured URL, and `orchestratorHandle`/`coreClient` via direct HTTP
 * references instead of the lazy module-globals mobile uses.
 *
 * Task cleanup #490 extracted everything Brain-owned into
 * `packages/brain/src/composition/agentic_ask.ts`. What remains here is
 * mobile-specific:
 *   - `pickProvider()` reads the keychain (mobile-only).
 *   - `createLLMProvider()` builds the AI-SDK language model using the
 *     stored API key (mobile-only).
 *   - `emptyAppView()` stub used when no AppView is wired (demo/dev).
 *   - `lazyOrchestratorHandle()` / `lazyCoreClient()` proxy to
 *     module-globals populated by `createNode` (mobile `bootstrap.ts`).
 */
async function tryBuildAgenticAsk(opts: {
  activeProvider: ProviderType | 'none' | undefined;
  appViewClient: BootServiceInputs['appViewClient'];
  /** Forwarded to `createQueryServiceTool` so WM-BRAIN-06d auto-fetch
   *  failures surface in production telemetry. */
  logger?: BootServiceInputs['logger'];
  /** Owner DID — forwarded into the per-ask persona_guard. See the
   *  call site above. */
  ownerDid?: string;
}): Promise<AgenticAskBundle | undefined> {
  if (opts.activeProvider === 'none') return undefined;

  // Hydrate per-tier model overrides from AsyncStorage BEFORE building
  // the LLM. `resolveModelId` reads them synchronously from an
  // in-memory cache, so the first call after a cold boot would miss
  // the user's picker selection unless we load here.
  await loadModelOverrides();

  const provider = await pickProvider(opts.activeProvider);
  if (provider === null) return undefined;

  const llm = await createLLMProvider(provider);
  if (llm === null) return undefined;
  // REAL_LIFE_FIXES_2 §18: the small checks go to Jev when the owner's model
  // runs on OpenRouter; otherwise to the owner's model.
  const decisions = await createDecisionBackend(provider);

  // Resolve the shared AppView for all tools — explicit > empty stub.
  // Mobile doesn't accept a separate AppView for the trust/search tools;
  // `opts.appViewClient` is the same handle the demo AppView feeds.
  const searchClient = opts.appViewClient ?? emptyAppView();

  // Hand the shared builder fully-resolved handles. It assembles the
  // router + routed providers + intent classifier + guard scanner +
  // tool registry + registers post-publish LLM hooks — end-to-end
  // Python parity. See `packages/brain/src/composition/agentic_ask.ts`.
  // Both concrete AppView types (real `AppViewClient` + `AppViewStub`)
  // implement `searchServices` + `isDiscoverable`, so the caller-
  // supplied client satisfies the builder's typed surface directly —
  // no runtime cast needed.
  //
  // **Pattern A**: pass the singleton `ApprovalManager` so the
  // pipeline exposes `buildToolsForAsk` and the coordinator can
  // mint per-ask persona guards. The same singleton backs the
  // mobile chat UI's approval cards (`useChatApprovals`), so an
  // approval the LLM bails on shows up in the same operator surface.
  const approvalManager = getApprovalManager();

  // Mirror approval requests into the unified notifications inbox
  // (5.66). The bridge listens for every `requestApproval` and posts
  // an `'approval'`-kind item — the Notifications screen + tab badges
  // (5.67 / 5.69) read from the same store. Disposer is intentionally
  // unused: the approval-manager singleton outlives the boot scope and
  // a re-boot replaces the listener via `resetApprovalManager`.
  installApprovalInboxBridge(approvalManager);

  // Wire the brain's `draft_review` tool to the mobile-side
  // `startReviewDraft` runner. The agentic loop's LLM picks the tool
  // when the user asks to write / draft / publish a review of a
  // subject — no regex pre-empt, no English-only intent block-list.
  // The starter posts the inline lifecycle card into the main chat
  // thread, runs the inferer, and patches the card to `'ready'` when
  // the draft is done. The tool returns the draftId to the agent so
  // its narrative reply can stay short ("the draft is ready in the
  // chat") without re-stating the drafted text.
  setReviewDraftStarter(async (subjectPhrase: string) => {
    const { draftId } = await startReviewDraft({
      subjectPhrase,
      threadId: 'main',
    });
    return { draftId };
  });

  // Resolve an embedding provider when the active LLM is Gemini and
  // an API key is available. The runtime wires `registerCloudProvider`
  // so the enrichment pipeline embeds stored items and the reminder
  // planner's `gatherVaultContext` switches to hybrid (FTS5 + cosine)
  // retrieval. Failing soft is fine — no provider just means FTS5-
  // only context, which still works.
  const embedding = provider === 'gemini' ? await tryBuildGeminiEmbedding(provider) : undefined;

  // Pre-flight retrieval planner — same shape lite brain-server
  // wires. Mobile's fetchers stay in-process because vault SQLite
  // lives in the same Node process as Brain on the device:
  //   - vault search → `executeToolSearch` (which already routes
  //     through `getVaultReadBackend()` if set; mobile leaves it
  //     unset and hits SQLite directly).
  //   - person lookup → `getPeopleRepository()` filtered on
  //     normalised surface text.
  // `installedPersonas` is recomputed per /ask via `listPersonas()`
  // so a persona added by the user mid-session shows up in the
  // planner's menu without a reboot.
  const installedPersonas = (): { name: string; description: string }[] =>
    listPersonas().map((p) => ({
      name: p.name,
      description: MOBILE_PERSONA_DESCRIPTIONS[p.name] ?? '',
    }));
  const retrievalFetchers = {
    async vaultSearch(persona: string, query: string, opts?: { releaseSession?: string }) {
      const items = await executeToolSearch(persona, query, 5, opts?.releaseSession);
      return items.map((i) => ({
        id: i.id,
        content_l0: i.content_l0,
        ...(i.body !== undefined ? { body: i.body } : {}),
        persona,
      }));
    },
    // REAL_LIFE_FIXES_2 §9.2: an inventory question reads the newest items too.
    async recent(persona: string, limit: number, opts?: { releaseSession?: string }) {
      const items = browseRecent(
        persona,
        0,
        Date.now() + 1,
        limit,
        opts?.releaseSession !== undefined
          ? { sessionId: opts.releaseSession, audience: 'brain' }
          : undefined,
      );
      return items.map((i) => ({
        id: i.id,
        content_l0: i.content_l0 || i.summary || '',
        ...(i.body !== '' ? { body: i.body } : {}),
        persona,
      }));
    },
    async findPerson(name: string) {
      const repo = getPeopleRepository();
      if (repo === null) return [];
      const needle = name.trim().toLowerCase();
      return repo
        .listPeople()
        .filter((p) =>
          (p.surfaces ?? []).some((s) => s.status !== 'rejected' && s.normalizedSurface === needle),
        )
        .map((p) => ({
          canonicalName: p.canonicalName,
          ...(p.relationshipHint !== '' ? { relationshipHint: p.relationshipHint } : {}),
          surfaceSummary: (p.surfaces ?? [])
            .filter((s) => s.status !== 'rejected')
            .map((s) => s.surface)
            .slice(0, 3)
            .join(', '),
        }));
    },
  };

  // Delegate to the shared `@dina/home-node/ask-runtime` builder. The
  // builder constructs the pipeline + AskCoordinator from the same
  // inputs home-node-lite brain-server uses — mobile only differs in
  // the lazy handle pattern (orchestrator owned by `DinaNode`, not the
  // builder), which the builder accepts via `orchestratorHandle`.
  const runtime = buildHomeNodeAskRuntime({
    llm,
    providerName: provider as ProviderName,
    ...(decisions !== undefined ? { decisions } : {}),
    appView: searchClient,
    core: lazyCoreClient(),
    orchestratorHandle: lazyOrchestratorHandle(),
    workflowClient: lazyWorkflowClient(),
    // UCP (plan §4.2 U1): the catalogue tools, through the booted node's Core, and
    // the kick for this phone's guard worker (net_socket_wiring).
    ucpClient: lazyUcpClient(),
    ucpGuardKick: kickUcpGuard,
    ucpEnabled: ucpRunning,
    installedPersonas,
    retrievalFetchers,
    ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
    ...(embedding !== undefined ? { embedding } : {}),
    ...(opts.ownerDid !== undefined && opts.ownerDid !== '' ? { ownerDid: opts.ownerDid } : {}),
  });

  // Register the live router so Settings can hot-swap the cloud
  // provider without a reboot. Without this, switching BYOK keys
  // appears to work in Settings (ACTIVE moves) but the /ask path
  // keeps using the boot-time provider until the app restarts.
  registerAgenticRouter(runtime.pipeline.router);

  return { ...runtime.pipeline, askCoordinator: runtime.coordinator };
}

// `buildLightweightLLMCall` + `buildIntentClassifier` moved to
// `packages/brain/src/composition/agentic_ask.ts` during cleanup #490
// so the home-node-lite brain-server reuses them instead of
// duplicating. Mobile now consumes the same shared builder.

/** Empty AppView used by the agentic tools when no real client is
 *  supplied — lets the tool report "no candidates" rather than throw. */
function emptyAppView(): AppViewStub {
  return new AppViewStub();
}

/**
 * Resolve a Gemini embedding provider when an API key is available.
 * Returns `undefined` when no key is stored — the runtime then skips
 * embedding registration and the system falls back to FTS5-only
 * retrieval (query expansion still bridges most cases).
 */
async function tryBuildGeminiEmbedding(
  provider: ProviderType,
): Promise<
  { name: string; generate: ReturnType<typeof createGeminiEmbeddingProvider> } | undefined
> {
  try {
    const apiKey = await getApiKey(provider);
    if (apiKey === null || apiKey.length === 0) return undefined;
    return {
      name: 'gemini-embedding-001',
      generate: createGeminiEmbeddingProvider({ apiKey }),
    };
  } catch {
    // Keychain read failure or provider construction error → fall
    // back to no-embedding. Don't crash the boot.
    return undefined;
  }
}

async function pickProvider(override: ProviderType | undefined): Promise<ProviderType | null> {
  if (override !== undefined) return override;
  // Durable Settings-side selection wins (finding #5) — BUT only when
  // the user's selected provider STILL has an API key stored. Without
  // the key check, a persisted provider whose key was deleted (manual
  // keychain reset, user removed it elsewhere) would be treated as
  // active and the agentic loop would boot with no usable credential
  // (review #9). In that case we fall through to the first-configured
  // provider — the same behaviour as a first-run boot.
  const configured = await getConfiguredProviders();
  const persisted = await loadActiveProvider();
  if (persisted !== null && configured.includes(persisted)) {
    return persisted;
  }
  return configured[0] ?? null;
}

/**
 * Lazy handle to the orchestrator.
 *
 * The tool needs to call `issueQueryToDID`, but the orchestrator
 * instance is owned by the `DinaNode` returned from `createNode()`
 * which doesn't exist at tool-construction time. We return a thin
 * proxy that resolves the handle on first call via the module-level
 * singleton installed by `useNodeBootstrap`.
 *
 * Design tradeoff (finding #9): this uses a `require()` at call time
 * to avoid a real import cycle (`boot_capabilities → useNodeBootstrap
 * → boot_capabilities`). The alternatives are strictly worse:
 *   - Build tools AFTER `createNode` returns: requires a second
 *     wiring pass inside useNodeBootstrap for every provider change,
 *     duplicating the composer's work and making agenticAsk a live
 *     mutable state instead of an immutable boot input.
 *   - Pass a resolver closure in from the bootstrap hook: same
 *     problem — the hook becomes the authority on tool construction
 *     instead of this composer, splitting the logic.
 * The lazy proxy is the least-bad option: one module-global read,
 * guaranteed to be populated by the time the agentic loop runs (the
 * loop only fires inside `handleChat`, which runs post-start).
 */
function lazyOrchestratorHandle(): Parameters<typeof createQueryServiceTool>[0]['orchestrator'] {
  return {
    async issueQueryToDID(args) {
      // Deferred import to avoid a cycle: useNodeBootstrap → boot_capabilities
      // → useNodeBootstrap. At *call* time the bootstrap module is already
      // loaded because a query was only possible after the node started.
      const { getBootedNode } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy require breaks the useNodeBootstrap -> boot_capabilities import cycle at boot
        require('../hooks/useNodeBootstrap') as typeof import('../hooks/useNodeBootstrap');
      const node = getBootedNode();
      if (node === null) {
        throw new Error('query_service: DinaNode is not booted yet');
      }
      return node.orchestrator.issueQueryToDID(args);
    },
  };
}

/**
 * Lazy handle to the core client (PC-BRAIN-11). Same tradeoff as
 * `lazyOrchestratorHandle` — the client is owned by the DinaNode,
 * which doesn't exist at tool-construction time. The
 * ask loop's tools each need a few methods, listed here.
 */
export function lazyCoreClient(): Parameters<typeof createFindPreferredProviderTool>[0]['core'] &
  AskCoordinatorCoreClient &
  Pick<
    import('@dina/core').CoreClient,
    | 'agentPersonaAccessCheck'
    | 'agentPersonaAccessRequest'
    | 'vaultQuery'
    | 'vaultGet'
    | 'vaultList'
    | 'vaultItemsForPerson'
    | 'memoryToC'
    | 'listPluginToolCapabilities'
    | 'invokePluginTool'
    | 'contactLookup'
    | 'listContacts'
    | 'openGroupPlan'
    | 'getGroupPlan'
    | 'listGroupPlanHandles'
    | 'promisesList'
    | 'talkSend'
    | 'ownerExportPrepare'
    | 'forgetPropose'
    | 'spendAllowanceList'
    | 'spendAllowancePropose'
    | 'spendAllowanceRevoke'
    | 'standingReplyList'
    | 'standingReplyPropose'
    | 'standingReplyRevoke'
    | 'serviceProviderStanding'
    | 'commitmentBrainView'
    | 'commitmentProposeChanges'
    | 'commitmentSetSavingShare'
  > {
  // All methods proxy through the booted node's BRAIN client (its workflow
  // calls are stamped `brain`, as on the server); the owner's client is
  // never handed to the ask loop. The node is
  // always available by the time these are called (the pipeline is only
  // invoked mid-ask, well after boot). Returning [] / null on the cold
  // path keeps tool calls on fail-soft rails rather than throwing.
  function node() {
    const { getBootedNode } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy require breaks the useNodeBootstrap -> boot_capabilities import cycle at boot
      require('../hooks/useNodeBootstrap') as typeof import('../hooks/useNodeBootstrap');
    return getBootedNode();
  }
  function booted() {
    const n = node();
    if (n === null) throw new Error('lazyCoreClient: DinaNode not booted');
    return n.brainCoreClient;
  }
  return {
    // An agent's ask: Core decides every persona and raises the owner's card.
    // Without these the ask falls to the deny-all guard. Before boot they
    // throw, which every caller reads as no access.
    async agentPersonaAccessCheck(...args) {
      return booted().agentPersonaAccessCheck(...args);
    },
    async agentPersonaAccessRequest(...args) {
      return booted().agentPersonaAccessRequest(...args);
    },
    async vaultQuery(...args) {
      return booted().vaultQuery(...args);
    },
    async vaultGet(...args) {
      return booted().vaultGet(...args);
    },
    async vaultList(...args) {
      return booted().vaultList(...args);
    },
    async vaultItemsForPerson(...args) {
      return booted().vaultItemsForPerson(...args);
    },
    async memoryToC(...args) {
      return booted().memoryToC(...args);
    },
    // PROMISES_AND_WAITS.md: the `list_promises` tool registers only when the
    // ask's Core client has this, so it must be forwarded like the rest.
    async promisesList(...args) {
      return booted().promisesList(...args);
    },
    // The owner's chat tools (agentic_ask registers each only when this client
    // has its method). Missing here, "tell Sancho …", forget, export, spending
    // limits, standing replies and deal values never reached the phone's chat.
    async talkSend(...args) {
      return booted().talkSend(...args);
    },
    async ownerExportPrepare(...args) {
      return booted().ownerExportPrepare(...args);
    },
    async forgetPropose(...args) {
      return booted().forgetPropose(...args);
    },
    async spendAllowanceList(...args) {
      return booted().spendAllowanceList(...args);
    },
    async spendAllowancePropose(...args) {
      return booted().spendAllowancePropose(...args);
    },
    async spendAllowanceRevoke(...args) {
      return booted().spendAllowanceRevoke(...args);
    },
    async standingReplyList(...args) {
      return booted().standingReplyList(...args);
    },
    async standingReplyPropose(...args) {
      return booted().standingReplyPropose(...args);
    },
    async standingReplyRevoke(...args) {
      return booted().standingReplyRevoke(...args);
    },
    async serviceProviderStanding(...args) {
      return booted().serviceProviderStanding(...args);
    },
    async commitmentBrainView(...args) {
      return booted().commitmentBrainView(...args);
    },
    async commitmentProposeChanges(...args) {
      return booted().commitmentProposeChanges(...args);
    },
    async commitmentSetSavingShare(...args) {
      return booted().commitmentSetSavingShare(...args);
    },
    async findContactsByPreference(category: string) {
      return node()?.brainCoreClient.findContactsByPreference(category) ?? [];
    },
    // §5.A6 — `search_products` names a seller the owner already knows.
    // Cold path: no directory yet, so the seller stays unnamed.
    async contactLookup(query: string) {
      return (await node()?.brainCoreClient.contactLookup(query)) ?? null;
    },
    // §6 — `/ask` into installed plugins. Cold path: nothing installed, and an
    // ask before boot is a typed refusal the loop relays, never a throw.
    async listPluginToolCapabilities() {
      return (await node()?.brainCoreClient.listPluginToolCapabilities()) ?? [];
    },
    async invokePluginTool(input: import('@dina/core').InvokePluginToolInput) {
      const n = node();
      if (n === null)
        return { ok: false as const, code: 'registry_unavailable', message: 'DinaNode not booted' };
      return n.brainCoreClient.invokePluginTool(input);
    },
    async listServiceOffers(params?: { providerDid?: string; capability?: string }) {
      return (await node()?.brainCoreClient.listServiceOffers(params)) ?? [];
    },
    // GROUP_COORDINATION §11 — `coordinate_group` names guests from the
    // contact directory and hands the plan to Core. Cold path: no contacts
    // yet, and an ask before boot is a typed refusal the loop relays.
    async listContacts() {
      return (await node()?.brainCoreClient.listContacts()) ?? [];
    },
    async openGroupPlan(input: import('@dina/core').OpenGroupPlanClientInput) {
      const n = node();
      if (n === null)
        return { ok: false as const, refusal: 'not_wired', detail: 'DinaNode not booted' };
      return n.brainCoreClient.openGroupPlan(input);
    },
    async getGroupPlan(planId: string) {
      return (await node()?.brainCoreClient.getGroupPlan(planId)) ?? null;
    },
    async listGroupPlanHandles() {
      return (await node()?.brainCoreClient.listGroupPlanHandles()) ?? [];
    },
    async createWorkflowTask(input: import('@dina/core').CreateWorkflowTaskInput) {
      const n = node();
      if (n === null) throw new Error('lazyCoreClient.createWorkflowTask: DinaNode not booted');
      return n.brainCoreClient.createWorkflowTask(input);
    },
    async getWorkflowTask(id: string) {
      return node()?.brainCoreClient.getWorkflowTask(id) ?? null;
    },
    async completeWorkflowTask(id: string, result: string, resultSummary: string) {
      const n = node();
      if (n === null) throw new Error('lazyCoreClient.completeWorkflowTask: DinaNode not booted');
      return n.brainCoreClient.completeWorkflowTask(id, result, resultSummary);
    },
    async approveWorkflowTask(id: string) {
      const n = node();
      if (n === null) throw new Error('lazyCoreClient.approveWorkflowTask: DinaNode not booted');
      return n.brainCoreClient.approveWorkflowTask(id);
    },
    async cancelWorkflowTask(id: string, reason?: string) {
      const n = node();
      if (n === null) throw new Error('lazyCoreClient.cancelWorkflowTask: DinaNode not booted');
      return n.brainCoreClient.cancelWorkflowTask(id, reason);
    },
  };
}

type Bootstrap = typeof import('../hooks/useNodeBootstrap');

/**
 * The UCP tools' Core surface (search, and buying: carts and checkouts), through the booted node's in-process
 * client, read at call time. Before boot every call answers as Core would
 * with UCP not running, so the tool says so instead of throwing.
 */
function lazyUcpClient(): Pick<
  import('@dina/core').CoreClient,
  | 'searchUcp'
  | 'getUcpSearch'
  | 'raiseUcpSearchReview'
  | 'fetchUcpProducts'
  | 'ucpCart'
  | 'ucpCheckout'
> {
  function core() {
    // Required here, not imported: the bootstrap hook imports this module.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bootstrap = require('../hooks/useNodeBootstrap') as Bootstrap;
    return bootstrap.getBootedNode()?.coreClient ?? null;
  }
  const notRunning = { ok: false as const, status: 503, reason: 'ucp_unavailable' };
  return {
    searchUcp: async (input) => (await core()?.searchUcp(input)) ?? notRunning,
    getUcpSearch: async (id, session) => (await core()?.getUcpSearch(id, session)) ?? null,
    raiseUcpSearchReview: async (input) =>
      (await core()?.raiseUcpSearchReview(input)) ?? notRunning,
    fetchUcpProducts: async (input) => (await core()?.fetchUcpProducts(input)) ?? notRunning,
    ucpCart: async (input) => (await core()?.ucpCart(input)) ?? notRunning,
    ucpCheckout: async (input) => (await core()?.ucpCheckout(input)) ?? notRunning,
  };
}

/**
 * Lazy workflow client for `delegate_to_agent`. Same lazy pattern as
 * `lazyCoreClient` — DinaNode is constructed AFTER the agentic
 * pipeline is built, so the tool dereferences the booted node at
 * call time. When no node is booted (cold path) the create call
 * throws, which the registry surfaces as `execution_failed` to the
 * LLM — no silent no-op (would mask an unpaired-agent setup mistake).
 */
function lazyWorkflowClient(): Parameters<typeof createDelegateToAgentTool>[0]['core'] {
  return {
    async createWorkflowTask(input) {
      const { getBootedNode } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy require breaks the useNodeBootstrap -> boot_capabilities import cycle at boot
        require('../hooks/useNodeBootstrap') as typeof import('../hooks/useNodeBootstrap');
      const node = getBootedNode();
      if (node === null) {
        throw new Error('delegate_to_local_agent: DinaNode not booted yet');
      }
      return node.brainCoreClient.createWorkflowTask(input);
    },
    // No getWorkflowTask: delegate_to_agent fires-and-returns (async result
    // delivery via WorkflowEventConsumer), so it never polls the task.
  };
}
