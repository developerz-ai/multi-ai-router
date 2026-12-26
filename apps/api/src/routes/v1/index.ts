import type { Dialect } from "@multi-ai-router/core"
import { Hono } from "hono"
import { holdIdleClock } from "../../middleware/idleClock"
import { countUndispatched, markDispatched } from "../../middleware/requestCounting"
import { type RouterKeyEnv, routerKeyAuth } from "../../middleware/routerKeyAuth"
import type {
  CatalogListingDeps,
  CeilingKey,
  Dispatcher,
  HealthStore,
  RequestObserver,
  RouterKeyVerifier,
  RoutingCatalog,
  UpstreamOperation,
  VerifiedKey,
} from "../../services/dataplane"
import {
  catalogListing,
  freeListing,
  providerListing,
  reachableModel,
  reachableModels,
} from "../../services/dataplane"
import { FREE_MODEL_RANKING, type ModelCatalogStore } from "../../services/models"
import type { BillingRule } from "../../services/routing"
import type { KeyDayReader } from "../../services/usage-read"
import { renderCatalog, renderFreeModels, renderProviders } from "./catalog"
import { type LeaseRoutesDeps, leaseRoutes } from "./leases"
import { renderModel, renderModels } from "./models"

/**
 * The data-plane ingress surface — the six routes a client actually talks to
 * (docs/idea/06-protocol-translation.md#ingress-surface):
 *
 * | Path | Dialect | Operation |
 * |---|---|---|
 * | `POST /v1/messages` | Anthropic Messages | inference |
 * | `POST /v1/messages/count_tokens` | Anthropic Messages | count tokens |
 * | `POST /v1/chat/completions` | OpenAI Chat Completions | inference |
 * | `POST /v1/responses` | OpenAI Responses | inference |
 * | `POST /v1/embeddings` | OpenAI | embed |
 * | `GET /v1/models` | the models reachable by the presenting key | — |
 * | `GET /v1/models/:id` | one model, `404` if the presenting key cannot reach it | — |
 * | `GET /v1/free-models` | the reachable models that cost nothing, smartest first | — |
 *
 * **Both OpenAI paths are first-class, and that is not redundancy.** `/v1/responses` is where new
 * clients are going; `/v1/chat/completions` is what the installed base sends today. Neither is
 * deprecated.
 *
 * The two non-completion paths are on the list because real clients call them and a router that
 * 404s either half-works against those clients. Claude Code calls `count_tokens` unprompted, before
 * a turn, to decide when to compact its context; every RAG toolchain — LangChain, LlamaIndex,
 * Continue.dev — calls `embeddings` beside its chat traffic, and pointing one of them at a second
 * base URL to get it defeats the point of pooling credentials behind one endpoint.
 *
 * Both take the same key, the same scope intersection, and the same failover chain as inference;
 * only the operation differs, and only accounts that can answer it are planned
 * (`services/dataplane/egress/mode.ts`).
 *
 * `/v1/embeddings` names `openai-chat` as its ingress dialect for the error shape alone — an
 * embeddings body is dialect-neutral within the OpenAI family, and the egress gate treats both
 * OpenAI surfaces as one.
 *
 * Thin, as the conventions require: a handler names its ingress dialect and calls one service. The
 * dialect is fixed **per path** and never sniffed from a body — the path is the contract.
 * Everything else (routing, credentials, failover, relay, accounting) lives in
 * `services/dataplane/`.
 *
 * Mountable on its own: `app.route("/", dataPlaneRoutes(deps))`. Paths here are absolute.
 */

export interface DataPlaneRoutesDeps {
  readonly verifier: RouterKeyVerifier
  readonly dispatcher: Dispatcher
  readonly catalog: RoutingCatalog
  readonly health: HealthStore
  /**
   * The warm model catalog and the warm price book, for `GET /v1/catalog` — and the catalog alone
   * for `GET /v1/models`, where a Claude subscription's rows are the only enumerable thing it has.
   * Both optional: a runtime built without them serves every other route, and the catalog route
   * answers an empty list rather than 404ing a path that exists — the same reason a deployment with
   * no accounts lists no models.
   */
  readonly models?: Pick<ModelCatalogStore, "describe" | "modelsOf">
  readonly prices?: CatalogListingDeps["prices"]
  /**
   * What no account may be billed for on a key, so no listing offers it.
   * Optional: without it every key is listed everything.
   */
  readonly billingRule?: (key: CeilingKey) => BillingRule | undefined
  /**
   * What the presenting key used today, for `GET /v1/providers` alone: the one listing that reads
   * Postgres, bounded and never failing. Optional: without it the listing says `usage: null`.
   */
  readonly keyUsage?: KeyDayReader
  readonly now?: () => Date
  /**
   * `Env.serverIdleTimeoutSeconds`: what an inference request's idle clock is restored to once its
   * answer no longer needs it off (`middleware/idleClock.ts`).
   */
  readonly serverIdleTimeoutSeconds: number
  /**
   * Counts an inference request that ended before the dispatcher saw it (a refused key, a key
   * store that could not answer) in `router_requests_total` — `middleware/requestCounting.ts`.
   */
  readonly onUndispatched?: RequestObserver
  /**
   * Key vending's routes (`/v1/leases`, `/v1/pools/:pool/status|events`). Absent: not mounted.
   * Same key verifier as inference, a separate service — it never touches the routing catalog.
   */
  readonly vend?: Pick<LeaseRoutesDeps, "leases" | "events" | "keepaliveSeconds">
}

/** Where these routes mount. Absolute paths, so the mount point is the root. */
export const DATA_PLANE_BASE_PATH = "/"

interface IngressRoute {
  readonly path: string
  readonly dialect: Dialect
  /** Omitted is inference, which is what every path but the token count and the embedding performs. */
  readonly operation?: UpstreamOperation
}

const INGRESS: readonly IngressRoute[] = [
  { path: "/v1/messages", dialect: "anthropic" },
  { path: "/v1/messages/count_tokens", dialect: "anthropic", operation: "count-tokens" },
  { path: "/v1/chat/completions", dialect: "openai-chat" },
  { path: "/v1/responses", dialect: "openai-responses" },
  { path: "/v1/embeddings", dialect: "openai-chat", operation: "embeddings" },
]

export function dataPlaneRoutes(deps: DataPlaneRoutesDeps): Hono<RouterKeyEnv> {
  const routes = new Hono<RouterKeyEnv>()
  const guard = routerKeyAuth(deps.verifier)
  const now = deps.now ?? (() => new Date())
  const hold = holdIdleClock(deps.serverIdleTimeoutSeconds)

  for (const route of INGRESS) {
    const counted = countUndispatched(route.dialect, deps.onUndispatched)
    routes.post(route.path, counted, guard, hold, (c) => {
      markDispatched(c.req.raw)
      return deps.dispatcher.dispatch({
        ingress: route.dialect,
        ...(route.operation === undefined ? {} : { operation: route.operation }),
        request: c.req.raw,
        key: c.get("routerKey"),
        requestId: c.get("requestId"),
        ...(c.get("correlationId") === undefined
          ? {}
          : {
              identity: {
                correlationId: c.get("correlationId"),
                clientRequestId: c.get("clientRequestId") ?? null,
              },
            }),
      })
    })
  }

  // The warm model catalog rides along so a Claude subscription — which has no `supported_models`
  // to advertise and no HTTP listing to discover them from — lists what its Agent SDK reported.
  routes.get("/v1/models", guard, (c) =>
    renderModels(
      c,
      reachableModels(
        deps.catalog,
        deps.health,
        c.get("routerKey"),
        now(),
        deps.models,
        deps.billingRule?.(c.get("routerKey")),
      ),
      now(),
    ),
  )

  // Throws `ModelNotFoundError` (404) when the presenting key's scope can't reach the id; the
  // error handler renders it in the client's dialect same as any other thrown `RouterError`.
  // `.+`: an aggregator's ids hold a slash (`liquid/lfm-3-1.7b:free`), and not every client encodes it.
  routes.get("/v1/models/:id{.+}", guard, (c) => {
    const at = now()
    const model = reachableModel(
      deps.catalog,
      deps.health,
      c.get("routerKey"),
      c.req.param("id"),
      at,
      deps.models,
      deps.billingRule?.(c.get("routerKey")),
    )
    return renderModel(c, model, at)
  })

  const listCatalog = (key: VerifiedKey) => {
    const { models, prices } = deps
    if (models === undefined || prices === undefined) return []
    return catalogListing(
      {
        catalog: deps.catalog,
        health: deps.health,
        models,
        prices,
        billingRule: deps.billingRule?.(key),
      },
      key,
      now(),
    )
  }

  // This router's own listings. Same key, same scope intersection, richer answer — see `catalog.ts`
  // for why they are separate paths rather than more fields on `/v1/models`.
  routes.get("/v1/catalog", guard, (c) => renderCatalog(c, listCatalog(c.get("routerKey"))))

  routes.get("/v1/free-models", guard, (c) =>
    renderFreeModels(c, freeListing(listCatalog(c.get("routerKey")), FREE_MODEL_RANKING)),
  )

  routes.get("/v1/providers", guard, async (c) => {
    const key = c.get("routerKey")
    // Read first, so the live status beside it is as of the answer and not of the question.
    const usage = (await deps.keyUsage?.(key.id)) ?? null
    const providers = providerListing({ catalog: deps.catalog, health: deps.health }, key, now())
    return renderProviders(c, providers, usage)
  })

  if (deps.vend !== undefined)
    routes.route(
      "/",
      leaseRoutes({
        verifier: deps.verifier,
        ...deps.vend,
        serverIdleTimeoutSeconds: deps.serverIdleTimeoutSeconds,
      }),
    )

  return routes
}
