/**
 * Per-service authorization matrix.
 *
 * Maps (path, caller_type) → allowed/denied. Matches the server's
 * auth middleware exactly.
 *
 * Caller types:
 *   brain:     vault/query, vault/store, staging/*, pii/scrub, vault/kv, memory/*
 *   admin:     persona/unlock, persona/lock, devices, export, pair, approvals
 *   connector: staging/ingest only
 *   device:    all read endpoints (query, list), approvals
 *   agent:     vault/query (via session grant), staging/ingest, api/ask (with session)
 *
 * Paths are matched by prefix: "/v1/staging" matches "/v1/staging/ingest",
 * "/v1/staging/claim", etc.
 *
 * Source: core/internal/middleware/authz.go, ARCHITECTURE.md Section 18.4
 */

export type CallerType =
  | 'owner'
  | 'brain'
  | 'admin'
  | 'connector'
  | 'device'
  | 'agent'
  | 'plugin'
  /**
   * TRADE_FIRST_STRATEGY §6.2 — a paired device with role 'staff'.
   * DELIBERATELY absent from every rule below except the commerce
   * trade surface: first-match-wins plus the final deny makes an
   * unlisted caller type fail closed on the whole API, which is the
   * §6.6 posture (no vault, no personas, no approvals, no pairing,
   * no settings). The trade routes admit staff through the
   * staff-grant gate, never through this matrix alone.
   */
  | 'staff'
  /**
   * WEB_OWNER_SURFACE_PLAN §3.3 — a paired device with role 'owner' (a
   * browser the owner connected). Absent from EVERY rule below, so the
   * matrix refuses it everywhere: it acts only through the host's owner
   * entry point, which verifies the signature and marks the request as
   * the owner.
   */
  | 'owner_device'
  /**
   * A2A design §4.1 — the inbound A2A gateway: a separate process with its
   * own service key (index 3), no vault keys and no principal resolution.
   * Exactly its allowlist below; everything else fails closed.
   */
  | 'gateway';

/**
 * Authorization rules: each entry maps a path prefix to the set of
 * caller types allowed to access it.
 *
 * More specific paths are listed first. The first matching prefix wins.
 */
/**
 * A rule matches when the path has `prefix` (boundary-safe) AND — when
 * `suffix` is present — ends with that suffix. Suffix rules exist for
 * the plugin P0 matrix (PLUGIN_ARCHITECTURE.md §9.0): the six allowed
 * verbs live at `/v1/workflow/tasks/:id/<verb>`, which pure prefix
 * matching cannot carve out of the wider tasks sub-tree. Suffix rules
 * are listed BEFORE their generic prefix so first-match-wins keeps the
 * plugin surface minimal: claim / heartbeat / progress / complete /
 * fail / healthz — nothing else, in any phase (ingest + notify are P3
 * handler-gated additions, not present here yet).
 */
interface AuthzRule {
  prefix: string;
  suffix?: string;
  /** When set, the rule claims only this HTTP method (suffix rules are
   * POST-only verbs; without this, GET /v1/workflow/tasks/complete — a
   * task id literally named "complete" — would match the suffix rule
   * and leak read access to callers the generic rule excludes). */
  method?: string;
  /** When true, the rule matches ONLY the exact path (not a boundary
   * prefix). Audit D1: without this, `/v1/workflow/tasks/claim` as a
   * prefix authorizes a plugin for `/claim/<anything>` too — harmless
   * today (no such route → 404) but a latent over-authorization if a
   * `/claim/*` sub-route is ever added. Exact-match closes it. */
  exact?: boolean;
  /** Require exactly one non-empty path segment after `prefix`. */
  singleSegmentTail?: boolean;
  allowed: Set<CallerType>;
}

// The rule table is checked by Dafny: see authz.dfy and docs/VERIFICATION.md.
const AUTHZ_RULES: AuthzRule[] = [
  // OPENAI_DOTS_INTEGRATION §6.4 — the agent's tender-draft lane: draft a
  // tender and read its own draft's progress. Nothing else under
  // /v1/commerce admits an agent; the handlers check the session and scope.
  {
    prefix: '/v1/commerce/agent/tender-drafts',
    method: 'POST',
    exact: true,
    allowed: new Set(['agent']),
  },
  {
    prefix: '/v1/commerce/agent/tender-drafts/status',
    method: 'GET',
    exact: true,
    allowed: new Set(['agent']),
  },
  // HOSTED_DINA §6.3 — the owner drives Dina from ChatGPT: the dot opens
  // and awards its own drafts, searches suppliers and carries the owner's
  // verdict on one. The handlers admit the `dot` scope alone.
  ...[
    ['/v1/commerce/agent/tender-drafts/open', 'POST'],
    ['/v1/commerce/agent/tender-drafts/award', 'POST'],
    ['/v1/commerce/agent/suppliers/search', 'GET'],
    ['/v1/commerce/agent/suppliers/review', 'POST'],
  ].map(([prefix, method]): AuthzRule => ({
    prefix: prefix as string,
    method: method as string,
    exact: true,
    allowed: new Set<CallerType>(['agent']),
  })),
  // TRADE_FIRST_STRATEGY §6 — the staff surface: EXACTLY the routes the
  // grant scopes act through (§6.5's table) plus the two clerk reads and
  // the PIN prover. The route handlers apply the staff-grant gate
  // (scope, install role, value cap, currency, presence) on top; these
  // rows only open the door to it. Exact + method-bound throughout, so
  // no sub-path or other verb inherits the admission; every OTHER trade
  // route (statement, books-export, opening or comparing a tender,
  // revshare, khata authoring) falls through to the owner-only commerce
  // rule below.
  {
    prefix: '/v1/commerce/trade/delivery-receipt',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/trade/unanswered',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/trade/inbox',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/trade/staff-presence',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/orders/drafts/confirm',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/orders/drafts/approve',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/orders/drafts/submit',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/orders/decide',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  // NEGOTIATION_PLAN §4.7 — a clerk with a buyer-side `commerce_submit`
  // grant awards a negotiated tender, or holds an order from a held quote,
  // and sends it, inside the cap the owner set; the handlers re-check the
  // live grant, presence and the cap, and send the owner a card above it.
  {
    prefix: '/v1/commerce/trade/tender/ranking',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/trade/tender/award',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  // The bargaining story behind the ranking: read-only, the same purchasing
  // check as the ranking (the handler re-checks the clerk's live grant).
  {
    prefix: '/v1/commerce/trade/tender/story',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/buyer/quotes',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/orders/from_quote',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/orders/submit',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  // JIFFY_MERCHANT_INTEGRATION_PLAN §3.2 — the integration surface. An
  // integration device is paired as staff; the matrix opens each door to
  // that caller class and the handler re-checks the LIVE grant for the
  // door's own scope (`integration_*`). Exact + method-bound, like the trade
  // rows above; nothing under `/v1/commerce/integration/` inherits.
  {
    prefix: '/v1/commerce/integration/status',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/orders',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/catalogs',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/catalog/drafts',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/catalog/refresh',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/settings',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/settings/proposal',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/orders/attachments',
    method: 'POST',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  {
    prefix: '/v1/commerce/integration/orders/attachments',
    method: 'GET',
    exact: true,
    allowed: new Set(['owner', 'staff']),
  },
  // Interactive-run control (INTERACTIVE_SERVICES_ARCHITECTURE.md §12.5) —
  // OWNER-ONLY. Every /v1/run/* mutation rejects Brain/agent/plugin/service.
  // Only the owner principal (never `trustedInProcess`, never a signed
  // brain/admin/connector/device/agent/plugin caller) may create or steer a
  // run. On the signed HTTP surface no caller resolves to `owner` in V1, so
  // this rule denies every signed caller here (defense-in-depth); the
  // in-process owner path is enforced additionally by the in-handler guard.
  // PLUGIN_ARCHITECTURE §6 — Brain routes `/ask` into installed plugins
  // through two narrow verbs: list the consented tool capabilities, and ask
  // for one to run. The producer gates every ask (a card the OWNER answers, or
  // a grant the owner minted); Brain may not decide the card (workflow verbs
  // refuse it). Every other `/v1/plugins/*` route stays owner-only in-handler.
  {
    prefix: '/v1/plugins/tool-capabilities',
    method: 'GET',
    exact: true,
    allowed: new Set(['brain', 'owner', 'admin', 'device']),
  },
  {
    prefix: '/v1/plugins/tool-invoke',
    method: 'POST',
    exact: true,
    allowed: new Set(['brain', 'owner', 'admin', 'device']),
  },
  // A2A Lane 1 (design §4.3): Brain proposes, reads its operations, lists
  // callable agents, and runs the guard. Exact and method-bound, so no other
  // /v1/a2a path or verb opens to it. Owner management lives under
  // /v1/owner/a2a and is checked in-handler.
  { prefix: '/v1/a2a/delegate', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/a2a/agents', method: 'GET', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/a2a/self', method: 'GET', exact: true, allowed: new Set(['brain']) },
  {
    prefix: '/v1/a2a/operations/',
    method: 'GET',
    singleSegmentTail: true,
    allowed: new Set(['brain']),
  },
  { prefix: '/v1/a2a/guard/next', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/a2a/guard/verdict', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/a2a/turns', method: 'POST', exact: true, allowed: new Set(['brain']) },
  // UCP (plan §3.11, §3.16): merchant search, its owner card, and the guard over merchant text.
  { prefix: '/v1/ucp/search', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/ucp/search/review', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/ucp/search/', method: 'GET', singleSegmentTail: true, allowed: new Set(['brain']) },
  { prefix: '/v1/ucp/products', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/ucp/guard/next', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/ucp/guard/verdict', method: 'POST', exact: true, allowed: new Set(['brain']) },
  // UCP plan §3.7, U2.7: carts and checkouts, by handle; Brain only.
  { prefix: '/v1/ucp/cart', method: 'POST', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/ucp/checkout', method: 'POST', exact: true, allowed: new Set(['brain']) },
  // A2A Lane 2 (design §4.1, §4.3, §7.5): the gateway's whole allowlist.
  // Every client-facing route is a POST under /v1/a2a/ingress/, as are its
  // two delivery doors; the public card is the one GET. No other path or
  // verb opens to it, and no one else may use these doors.
  { prefix: '/v1/a2a/ingress/message', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/message/stream', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/tasks/list', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/tasks/', suffix: '/get', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/tasks/', suffix: '/cancel', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/tasks/', suffix: '/subscribe', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/push-configs/', suffix: '/create', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/push-configs/', suffix: '/get', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/push-configs/', suffix: '/list', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/push-configs/', suffix: '/delete', method: 'POST', allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/extended-card', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/events/claim', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/events/ack', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/ingress/did/complete', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/a2a/card', method: 'GET', exact: true, allowed: new Set(['gateway']) },
  // UCP plan §3.13: order webhooks, forwarded by the same public gateway; its alone.
  { prefix: '/v1/ucp/ingress/webhook', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  { prefix: '/v1/ucp/ingress/oauth-callback', method: 'POST', exact: true, allowed: new Set(['gateway']) },
  // Who may call Brain (A2A design §4.1): Brain reads it over its own signed
  // link, and nothing else may (it names the owner's devices).
  { prefix: '/v1/brain/callers', method: 'GET', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/run', allowed: new Set(['owner']) },
  // OWNER-ONLY (PSVC-4). Watch/subscription management is the subscriber's own
  // standing work — same boundary as /v1/run: every signed caller is denied
  // here, and the in-process owner path is enforced by the in-handler guard.
  { prefix: '/v1/watch', allowed: new Set(['owner']) },
  // OWNER-ONLY (§16.2, WS-4.3). The reconciliation census lists counterparties
  // and the orders this node cannot answer for — a map of exactly where the
  // supplier is vulnerable, and the last thing to expose to a plugin or a
  // paired agent. Same boundary as /v1/run and /v1/watch: no signed caller
  // resolves to `owner`, so every signed caller is denied here.
  { prefix: '/v1/commerce', allowed: new Set(['owner']) },
  // OWNER-ONLY (GROUP_COORDINATION §7, §12). A group plan is the organizer's
  // private memory of who was asked and what each household chose to
  // disclose — never a guest's, a vendor's, a plugin's or an agent's to read.
  // Same boundary as /v1/run, /v1/watch and /v1/commerce.
  // …with two doors for Brain (§11): open a plan, read its fold. Exact and
  // method-bound, like the plugin tool-invoke rows, so no decision route
  // inherits the admission; the handlers re-check the same two shapes.
  {
    prefix: '/v1/coordination/plans',
    method: 'POST',
    exact: true,
    allowed: new Set(['brain', 'owner', 'admin', 'device']),
  },
  {
    prefix: '/v1/coordination/plans/',
    method: 'GET',
    singleSegmentTail: true,
    allowed: new Set(['brain', 'owner', 'admin', 'device']),
  },
  // …and the handles list: id, intent, state and chosen slot per plan — no
  // guest, reply or disclosure — so a later turn can find the plan it means.
  {
    prefix: '/v1/coordination/handles',
    method: 'GET',
    exact: true,
    allowed: new Set(['brain', 'owner', 'admin', 'device']),
  },
  { prefix: '/v1/coordination', allowed: new Set(['owner']) },
  // COMMITMENT_KERNEL §7, §15 step 5 — Brain's own door: its view of the model
  // (never the Core form) and changes it proposes, each a card for the owner.
  // Before the owner-only rule below, which it narrows.
  { prefix: '/v1/commitment/brain', allowed: new Set(['brain']) },
  // COMMITMENT_KERNEL §7 — the owner's value model and its Core form. Owner
  // only: Brain never reads the walk-away point, limits, totals or asking terms.
  { prefix: '/v1/commitment', allowed: new Set(['owner']) },
  // Connected-agent policy is owner-only in-handler. Signed access is limited
  // to the node's own admin/device DID; the handler verifies the exact DID.
  { prefix: '/v1/owner/agent-policies', allowed: new Set(['owner', 'admin', 'device']) },
  // UCP (plan §4.2 U1): the owner's merchant and context settings, and a search as the owner sees it.
  { prefix: '/v1/owner/ucp/settings', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  // §3.14: My Orders for UCP orders, and the owner marking a webhook-only one done.
  { prefix: '/v1/owner/ucp/orders', method: 'GET', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/orders/done', method: 'POST', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  // §3.17: the owner's linked accounts at merchants: list, start, unlink, and a callback the app caught.
  { prefix: '/v1/owner/ucp/links', method: 'GET', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/links/start', method: 'POST', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/links/unlink', method: 'POST', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/links/callback', method: 'POST', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/links/dismiss', method: 'POST', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/publication', method: 'GET', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  { prefix: '/v1/owner/ucp/publication', method: 'POST', exact: true, allowed: new Set(['owner', 'admin', 'device']) },
  {
    prefix: '/v1/owner/ucp/searches/',
    method: 'GET',
    singleSegmentTail: true,
    allowed: new Set(['owner', 'admin', 'device']),
  },
  {
    prefix: '/v1/owner/ucp/searches/',
    suffix: '/trust',
    method: 'GET',
    allowed: new Set(['owner', 'admin', 'device']),
  },
  { prefix: '/v1/owner/reasoning', allowed: new Set(['owner', 'admin', 'device']) },

  // A connected coding host may discover only its own active bindings. The
  // handler filters by the signature-authenticated principal DID and current
  // owner; exact GET keeps backend administration owner-only.
  {
    prefix: '/v1/reasoning/backends/self',
    method: 'GET',
    exact: true,
    allowed: new Set(['agent']),
  },
  // Reasoning backend administration is owner-only in-handler. A connected
  // backend can use the worker routes below but cannot create or widen its own
  // binding.
  {
    prefix: '/v1/reasoning/backends',
    allowed: new Set(['owner', 'admin', 'device']),
  },
  // Connected coding hosts and the split internal Brain may process only
  // dedicated reasoning jobs. Exact backend/principal/session checks live in
  // the route and broker.
  { prefix: '/v1/reasoning', allowed: new Set(['brain', 'agent']) },

  // Vault — Brain reads/writes, device reads, agent reads (via grant)
  { prefix: '/v1/vault/store/batch', allowed: new Set(['brain']) },
  { prefix: '/v1/vault/store', allowed: new Set(['brain']) },
  { prefix: '/v1/vault/query', allowed: new Set(['brain', 'device', 'agent']) },
  { prefix: '/v1/vault/item/', allowed: new Set(['brain', 'device']) },
  // Newest-first listing (browse_vault, inventory pre-fetch): same callers as
  // a single item; the route runs the agent gate and records the release.
  { prefix: '/v1/vault/list', allowed: new Set(['brain', 'device']) },
  { prefix: '/v1/vault/kv/', allowed: new Set(['brain', 'device']) },

  // Staging — Brain full access, connector ingest only
  { prefix: '/v1/staging/ingest', allowed: new Set(['brain', 'connector']) },
  { prefix: '/v1/staging/claim', allowed: new Set(['brain']) },
  { prefix: '/v1/staging/resolve', allowed: new Set(['brain']) },
  { prefix: '/v1/staging/fail', allowed: new Set(['brain']) },
  { prefix: '/v1/staging/extend-lease', allowed: new Set(['brain']) },

  // Persona management — Admin only
  { prefix: '/v1/persona/unlock', allowed: new Set(['admin']) },
  { prefix: '/v1/persona/lock', allowed: new Set(['admin']) },
  { prefix: '/v1/personas', allowed: new Set(['admin', 'brain', 'device']) },

  // Identity — Admin + Brain (read)
  { prefix: '/v1/did', allowed: new Set(['admin', 'brain']) },

  // A paired client may revoke only itself. The route takes no caller-supplied
  // device id, so this does not widen device management to agents/plugins.
  {
    prefix: '/v1/devices/self',
    method: 'DELETE',
    exact: true,
    allowed: new Set(['device', 'agent', 'plugin']),
  },

  // Devices — Admin only
  { prefix: '/v1/devices', allowed: new Set(['admin']) },

  // Device pairing — Admin generates the code; `/v1/pair/complete`
  // is explicitly `auth: 'public'` on the route itself (the code
  // itself is the credential), so we only list the admin-gated
  // initiate endpoint here.
  { prefix: '/v1/pair/initiate', allowed: new Set(['admin']) },

  // Export/Import — Admin only
  { prefix: '/v1/export', allowed: new Set(['admin']) },
  { prefix: '/v1/import', allowed: new Set(['admin']) },

  // Approvals — Admin + Device (user approves from UI)
  { prefix: '/v1/approvals', allowed: new Set(['admin', 'device']) },

  // PII — Brain
  { prefix: '/v1/pii/', allowed: new Set(['brain']) },

  // Owner settings (REAL_LIFE_FIXES_2 §0) — Brain reads guard modes and the
  // owner's time zone; writes are owner-only (checked again on the route).
  { prefix: '/v1/settings/', method: 'GET', allowed: new Set(['brain', 'owner', 'device', 'admin']) },
  { prefix: '/v1/settings/', method: 'PUT', allowed: new Set(['owner', 'device', 'admin']) },

  // Working Memory — Brain (touch on ingest, read ToC on reasoning).
  // §5.5 design doc: narrow prefix, read-only ToC + POST-touch for ingest.
  // Source: Go adminEndpointChecker.allowedForBrain (auth.go).
  { prefix: '/v1/memory/', allowed: new Set(['brain']) },

  // People graph — Brain owns the write surface
  // (post-publish extractor in the staging drain).
  { prefix: '/v1/people/', allowed: new Set(['brain']) },

  // Staging inbox — Brain owns remember/connectors drain over signed HTTP.
  { prefix: '/v1/staging/', allowed: new Set(['brain']) },

  // Audit — Admin + Brain
  { prefix: '/v1/audit/', allowed: new Set(['admin', 'brain']) },

  // Owner-private contact-service decision log — OWNER surfaces only, NEVER
  // Brain. This is sensitive social-tier metadata (who was soft-rejected, at
  // what closeness); surfacing it to the Brain/LLM would violate the
  // "owner-private" invariant (CONTACT_SERVICES_ARCHITECTURE.md §2/§10). Listed
  // BEFORE the broader `/v1/contacts` rule so the more-specific prefix wins
  // (first-match iteration). The mobile app reads this log in-process; this
  // route is for owner-authenticated out-of-process / thin clients.
  { prefix: '/v1/contacts/service-decisions', allowed: new Set(['admin', 'device']) },

  // Contacts — Admin + Brain
  { prefix: '/v1/contacts', allowed: new Set(['admin', 'brain']) },

  // Reminders — Admin + Brain + Device (both singular and plural paths)
  { prefix: '/v1/reminder', allowed: new Set(['admin', 'brain', 'device']) },
  { prefix: '/v1/reminders', allowed: new Set(['admin', 'brain', 'device']) },

  // Promises and waits (docs/PROMISES_AND_WAITS.md) — read-only; never agents.
  { prefix: '/v1/promises', allowed: new Set(['admin', 'brain', 'owner', 'device']), method: 'GET', exact: true },

  // Daily plan (docs/DAILY_PLAN.md §6) — the owner's agents send tasks and
  // read back their own tasks' state. The origin is the signed caller DID.
  { prefix: '/v1/plan/inbox', allowed: new Set(['admin', 'device', 'agent']), method: 'POST', exact: true },
  { prefix: '/v1/plan/status', allowed: new Set(['admin', 'device', 'agent']), method: 'GET', exact: true },

  // Notification log (R4-03) — the durable inbox backing. Brain dual-writes
  // through it across the split boundary; same caller set as reminders.
  { prefix: '/v1/notifications', allowed: new Set(['admin', 'brain', 'device']) },

  // Live ask records (FIXES F11) — Brain keeps an ask waiting on approval
  // here so it survives a restart. Brain only: a device has no business
  // reading other callers' questions.
  { prefix: '/v1/ask-records', allowed: new Set(['admin', 'brain']) },

  // Notify — Brain
  { prefix: '/v1/notify', allowed: new Set(['brain']) },

  // D2D messaging — Brain
  { prefix: '/v1/msg/', allowed: new Set(['brain']) },

  // D2D quarantine review (unknown-sender messages) — owner-private, so
  // Brain (proxying the web SPA) + Admin only; NOT device/agent/connector.
  { prefix: '/v1/d2d/', allowed: new Set(['brain', 'admin']) },

  // Service discovery + workflow (service discovery scenario) — Brain owns publish
  // flow + orchestrates queries; Admin can read/write config from the UI.
  // Coding agents use the payload-bound, owner-approved `/v1/agent/service/*`
  // facades instead of these direct mutation routes.
  { prefix: '/v1/service/', allowed: new Set(['brain', 'admin']) },

  // Workflow-task lifecycle — Brain owns the surface; Admin reads for
  // diagnostics + approves from the app UI. Paired dina-agent devices
  // (role='agent') additionally claim + heartbeat + progress + complete
  // + fail delegation tasks via the /v1/workflow/tasks/ sub-tree. More
  // specific prefix listed first so agent rule wins for task endpoints.
  // NOTE: prefix authz is path-only and can't carve out the dynamic
  // `/:id/approve` + `/:id/cancel` suffixes, so the OWNER-only restriction
  // on the approve/deny *decision* (an agent must never self-approve its own
  // persona-access grant or intent proposal) is enforced in the route
  // handler — see `ownerDecisionGuard` in server/routes/workflow.ts.
  //
  // Plugin instances (§9.0 P0 matrix): claim + the four per-task verbs
  // ONLY — via the suffix rules below, which sit before the generic
  // sub-tree rule so a plugin caller never reaches create/list/get/
  // approve/cancel/running. In-handler, the six claim-time checks
  // (§9.1) gate WHAT a claim may take; this matrix gates WHERE a
  // plugin may speak at all.
  {
    prefix: '/v1/workflow/tasks/claim',
    method: 'POST',
    exact: true,
    allowed: new Set(['brain', 'admin', 'agent', 'plugin']),
  },
  {
    prefix: '/v1/workflow/tasks/',
    suffix: '/heartbeat',
    method: 'POST',
    allowed: new Set(['brain', 'admin', 'agent', 'plugin']),
  },
  {
    prefix: '/v1/workflow/tasks/',
    suffix: '/progress',
    method: 'POST',
    allowed: new Set(['brain', 'admin', 'agent', 'plugin']),
  },
  {
    prefix: '/v1/workflow/tasks/',
    suffix: '/complete',
    method: 'POST',
    allowed: new Set(['brain', 'admin', 'agent', 'plugin']),
  },
  {
    prefix: '/v1/workflow/tasks/',
    suffix: '/fail',
    method: 'POST',
    allowed: new Set(['brain', 'admin', 'agent', 'plugin']),
  },
  // A2A multi-turn (§7.7): only a paired runner asks an A2A caller for input.
  {
    prefix: '/v1/workflow/tasks/',
    suffix: '/input-required',
    method: 'POST',
    allowed: new Set(['agent']),
  },
  { prefix: '/v1/workflow/tasks/', allowed: new Set(['brain', 'admin', 'agent']) },
  { prefix: '/v1/workflow/', allowed: new Set(['brain', 'admin']) },

  // Session lifecycle — paired dina-agent opens a DID-bound, leased session
  // before work and ends it to revoke its grants. The plural list endpoint is
  // an exact sibling, not covered by the singular `/v1/session/` prefix.
  { prefix: '/v1/session/', allowed: new Set(['brain', 'admin', 'agent', 'device']) },
  { prefix: '/v1/sessions', allowed: new Set(['brain', 'admin', 'agent', 'device']) },

  // Agent intent validation — `dina validate` from OpenClaw + sample
  // agents. Paired agents POST
  // /v1/agent/validate (the submit endpoint) and poll
  // /v1/intent/proposals/:id/status (the status endpoint). Brain +
  // Admin + Device may also probe (chat orchestrator surfaces
  // proposals; admin UI inspects them).
  // REAL_LIFE_FIXES §1.4: chat thread storage for a split-process Brain.
  // Brain only — no device or agent reads another conversation through it.
  { prefix: '/v1/chat/', allowed: new Set(['brain']) },
  // REAL_LIFE_FIXES §7: the owner's chat messaging a contact. Brain only;
  // Core binds the send to the owner's recorded turn.
  { prefix: '/v1/talk/send', exact: true, allowed: new Set(['brain']) },
  // REAL_LIFE_FIXES_2 §4 — Brain proposes a forget from the owner's turn; Core plans and raises the card.
  { prefix: '/v1/forget/', allowed: new Set(['brain']) },
  // REAL_LIFE_FIXES_2 §5 — Brain prepares the readable export (manifest + id
  // only); only the owner's device fetches it (checked on the route).
  { prefix: '/v1/owner-export/prepare', method: 'POST', exact: true, allowed: new Set(['brain', 'owner', 'device', 'admin']) },
  { prefix: '/v1/owner-export/', method: 'GET', allowed: new Set(['owner', 'device', 'admin']) },
  // REAL_LIFE_FIXES_2 §14 — standing replies: Brain proposes from the owner's
  // turn (always a card); the owner or Brain-with-proof may list and revoke.
  { prefix: '/v1/standing-replies', allowed: new Set(['brain', 'owner', 'device', 'admin']) },
  // REAL_LIFE_FIXES_2 §15 — spend allowances: Brain proposes from the owner's
  // turn (a presence-gated card); the owner or Brain-with-proof lists and revokes.
  { prefix: '/v1/spend-allowances', allowed: new Set(['brain', 'owner', 'device', 'admin']) },
  // REAL_LIFE_FIXES §3.2: Core's persona-access decision for an agent/device
  // ask, keyed on Core's ask authority. Brain only — an agent never judges
  // its own access.
  { prefix: '/v1/agent/persona-access', exact: true, allowed: new Set(['brain']) },
  { prefix: '/v1/agent/', allowed: new Set(['brain', 'admin', 'device', 'agent']) },
  { prefix: '/v1/intent/', allowed: new Set(['brain', 'admin', 'device', 'agent']) },

  // User-facing API — Device (app UI) + Admin + Agent (with session for MT-38)
  { prefix: '/api/v1/ask', allowed: new Set(['device', 'admin', 'brain', 'agent']) },
  { prefix: '/api/v1/remember', allowed: new Set(['device', 'admin', 'brain']) },

  // Health check — everyone
  {
    prefix: '/healthz',
    allowed: new Set(['brain', 'admin', 'connector', 'device', 'agent', 'plugin']),
  },
];

/**
 * Check if a path matches a prefix with boundary safety.
 *
 * Matches Go's `hasPathPrefix`: the path must either equal the prefix
 * exactly, or the character at the prefix boundary must be '/'.
 * This prevents `/v1/vault/storefoo` from matching `/v1/vault/store`.
 *
 * Source: Go core/internal/middleware/auth.go hasPathPrefix()
 */
function hasPathPrefix(path: string, prefix: string): boolean {
  //@ verify
  //@ ensures \result ==> path.startsWith(prefix)
  //@ ensures \result && path.length > prefix.length && !prefix.endsWith('/') ==> path[prefix.length] === '/'
  //@ ensures path === prefix ==> \result
  if (!path.startsWith(prefix)) return false;
  // Exact match
  if (path.length === prefix.length) return true;
  // Prefix already ends with '/' — any continuation is fine
  if (prefix.endsWith('/')) return true;
  // Character at boundary must be '/'
  return path[prefix.length] === '/';
}

/**
 * Check if a caller type is authorized for an endpoint.
 *
 * Uses boundary-safe prefix matching to prevent `/v1/vault/storefoo`
 * from matching the `/v1/vault/store` rule. The path must either
 * equal the prefix exactly or continue with a `/` separator.
 *
 * @param callerType - The authenticated caller's type
 * @param method - HTTP method (unused currently — all methods share the same rule per path)
 * @param path - URL path (e.g., "/v1/vault/query")
 * @returns true if authorized
 */
export function isAuthorized(callerType: CallerType, method: string, path: string): boolean {
  //@ verify
  // Proved for every caller, method and path (docs/VERIFICATION.md):
  // the owner's browser devices act only through the owner entry point.
  //@ ensures callerType === 'owner_device' ==> !\result
  // Staff reach the commerce surface and nothing else.
  //@ ensures callerType === 'staff' && \result ==> path.startsWith('/v1/commerce/')
  // The A2A/UCP gateway reaches only its ingress doors and the public card.
  //@ ensures callerType === 'gateway' && \result ==> (method === 'POST' && (path.startsWith('/v1/a2a/ingress/') || path.startsWith('/v1/ucp/ingress/'))) || (method === 'GET' && path === '/v1/a2a/card')
  // A connector only ingests.
  //@ ensures callerType === 'connector' && \result ==> hasPathPrefix(path, '/v1/staging/ingest') || hasPathPrefix(path, '/healthz')
  // A plugin only revokes itself, works its tasks and checks health.
  //@ ensures callerType === 'plugin' && \result ==> (method === 'DELETE' && path === '/v1/devices/self') || (method === 'POST' && path.startsWith('/v1/workflow/tasks/')) || hasPathPrefix(path, '/healthz')
  // Only admin unlocks or locks a persona, exports, imports or starts pairing.
  //@ ensures \result && (hasPathPrefix(path, '/v1/persona/unlock') || hasPathPrefix(path, '/v1/persona/lock') || hasPathPrefix(path, '/v1/export') || hasPathPrefix(path, '/v1/import') || hasPathPrefix(path, '/v1/pair/initiate')) ==> callerType === 'admin'
  // Rule order matters for these two: a narrower rule must win over a wider one.
  //@ ensures callerType === 'brain' && hasPathPrefix(path, '/v1/contacts/service-decisions') ==> !\result
  //@ ensures callerType === 'agent' && path === '/v1/agent/persona-access' ==> !\result
  // Indexed, not for…of: LemmaScript loses the element type in a for…of.
  // eslint-disable-next-line @typescript-eslint/prefer-for-of
  for (let i = 0; i < AUTHZ_RULES.length; i++) {
    const rule: AuthzRule = AUTHZ_RULES[i];
    if (!hasPathPrefix(path, rule.prefix)) continue;
    // An `exact` rule claims ONLY its literal path — a longer path
    // sharing the prefix falls through to later rules.
    if (rule.exact === true && path !== rule.prefix) continue;
    if (rule.singleSegmentTail === true) {
      const tail = path.slice(rule.prefix.length);
      if (tail === '' || tail.includes('/')) continue;
    }
    // Suffix/method rules only claim their exact verb shape; a
    // non-match falls through to later (more generic) rules for the
    // same prefix.
    if (rule.suffix !== undefined && !path.endsWith(rule.suffix)) continue;
    if (rule.method !== undefined && rule.method !== method) continue;
    return rule.allowed.has(callerType);
  }
  // Unknown path — deny by default (fail-closed)
  return false;
}

/**
 * Get the full authorization matrix as a lookup table.
 * Maps path prefix → list of allowed caller types.
 */
export function getAuthorizationMatrix(): Record<string, CallerType[]> {
  const matrix: Record<string, CallerType[]> = {};
  for (const rule of AUTHZ_RULES) {
    // Suffix/method rules share a prefix with the generic sub-tree rule;
    // composite keys keep the diagnostic view lossless instead of
    // last-write-wins collapsing them.
    const key =
      rule.prefix +
      (rule.suffix !== undefined ? `*${rule.suffix}` : '') +
      (rule.singleSegmentTail === true ? ':segment' : '') +
      (rule.method !== undefined ? ` [${rule.method}]` : '');
    matrix[key] = Array.from(rule.allowed);
  }
  return matrix;
}
