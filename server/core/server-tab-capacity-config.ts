// A persisted administrator capacity override is deliberately separate from
// scheduler/model config and the broker's durable physical-resource ledger.
import { check } from "./auth";
import { serverTabLimit } from "./server-tab-pool";
import type { Store } from "./store";

export const SERVER_TAB_CAPACITY_KEY = "server-tab-capacity-config-v1";
export type ServerTabCapacityStartup = Readonly<{
  deploymentLimit: number | null;
  limit: number | null;
}>;

function validLimit(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 10000);
}
export async function configuredServerTabLimit(store: Store): Promise<number | null> {
  const value = await store.get<unknown>(SERVER_TAB_CAPACITY_KEY, null);
  if (!validLimit(value)) throw Error("Invalid persisted server tab capacity");
  return value;
}

// Called once before constructing the Engine's sole broker. A DB override
// never opts a previously unmanaged deployment into tab admission.
export async function loadServerTabCapacity(startupStore: Store, env = process.env): Promise<ServerTabCapacityStartup> {
  const deploymentLimit = serverTabLimit(env) ?? null;
  const configured = await configuredServerTabLimit(startupStore);
  return Object.freeze({
    deploymentLimit,
    limit: deploymentLimit === null ? null : (configured ?? deploymentLimit),
  });
}

export async function saveServerTabCapacity(store: Store, input: unknown) {
  check(input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).length === 1 && Object.hasOwn(input, "limit"), 400, "Expected {limit: integer 1..10000 or null}");
  const limit = (input as { limit: unknown }).limit;
  check(validLimit(limit), 400, "Server tab capacity must be an integer between 1 and 10000 or null");
  await store.put(SERVER_TAB_CAPACITY_KEY, limit);
}

// Read the configured next value and the actual current broker separately.
// The runtime-tool gate is still the original deployment switch, not a UI
// toggle. Saving capacity cannot restart, replace, or clear a live broker.
export async function serverTabCapacityStatus(store: Store, startup: ServerTabCapacityStartup, runningLimit: number | undefined) {
  const configuredLimit = await configuredServerTabLimit(store);
  const current = runningLimit ?? null;
  const nextRestartLimit = startup.deploymentLimit === null ? null : (configuredLimit ?? startup.deploymentLimit);
  const runtimeAdmissionGate = process.env.VEGA_RUNTIME_TAB_ADMISSION === "1";
  return {
    configuredLimit,
    deploymentLimit: startup.deploymentLimit,
    deploymentOptIn: startup.deploymentLimit !== null,
    runningLimit: current,
    nextRestartLimit,
    pendingRestart: current !== nextRestartLimit,
    runtimeAdmissionGate,
    runtimeAdmissionActive: current !== null && runtimeAdmissionGate,
  };
}
