import { expect, test } from "bun:test"
import { createInventoryMetrics } from "../../../src/observability/inventory"
import { createRegistry } from "../../../src/observability/registry"
import { account, inferencePool, pool, snapshot, vendPool } from "../routing/fixtures"

/** A vend member id: loadCatalog removes the account and its membership from the snapshot. */
const VEND = "d"

// 13.14: a pool losing its last serving member was visible only as client errors.
test("router_pool_serving_members counts each pool's active members, every pool, no inventory", () => {
  const registry = createRegistry()
  const metrics = createInventoryMetrics(registry, {})
  metrics.collect(
    snapshot(
      [
        account("a"),
        account("b", { status: "cooling_down" }),
        account("c", { status: "exhausted" }),
        account("e", { status: "needs_reauth" }),
      ],
      [
        // Vend pools reach this gauge through the vend-filtered catalog: no inference members.
        vendPool("vend-pool", [VEND]),
        pool("team", [VEND, "a", "b"]),
        inferencePool("spent", ["c", "e"]),
        // Inference-capable: the kubeez vend member is filtered out of the catalog roster,
        // leaving the LLM members here, so the pool is labelled inference, never vend.
        inferencePool("mixed-pool", [VEND, "a", "b"]),
      ],
    ),
  )
  const body = registry.expose()
  expect(body).toContain(
    'router_pool_serving_members{pool_id="team",kind="inference",pool_name="team"} 1',
  )
  expect(body).toContain(
    'router_pool_serving_members{pool_id="spent",kind="inference",pool_name="spent"} 0',
  )

  // A vend member is never an inference serving member, even when its account is active.
  expect(body).toContain(
    'router_pool_serving_members{pool_id="vend-pool",kind="vend",pool_name="vend-pool"} 0',
  )

  // A mixed pool is labelled inference, never vend: kind is the pool's declared capability.
  expect(body).toContain(
    'router_pool_serving_members{pool_id="mixed-pool",kind="inference",pool_name="mixed-pool"} 1',
  )
  expect(body).not.toContain('pool_id="mixed-pool",kind="vend"')

  // A deleted pool's series goes with it.
  metrics.collect(snapshot([account("a")], [pool("team", ["a"])]))
  expect(registry.expose()).not.toContain('pool_id="spent"')
})

test("router_pool_serving_members carries the operator's name for the pool, so an alert can say it", () => {
  const registry = createRegistry()
  const metrics = createInventoryMetrics(registry, {})
  const at = (name: string) => snapshot([account("a")], [{ ...pool("p1", ["a"]), name }])

  metrics.collect(at("Reviewers"))
  expect(registry.expose()).toContain(
    'router_pool_serving_members{pool_id="p1",kind="inference",pool_name="Reviewers"} 1',
  )

  // A rename replaces the series: two names for one pool would alert twice.
  metrics.collect(at("Review team"))
  expect(registry.expose()).toContain('pool_name="Review team"')
  expect(registry.expose()).not.toContain('pool_name="Reviewers"')
})
