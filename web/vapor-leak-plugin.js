import { readFile } from "node:fs/promises";

/**
 * Workaround for Vue 3.6.0-rc.14 `@vue/runtime-vapor` memory leak:
 *
 * `VaporComponentInstance` initializes `this.rawSlots = normalizedRawSlots || EMPTY_OBJ`
 * using the module-global frozen `EMPTY_OBJ`. When `defineVaporAsyncComponent`'s
 * `createInnerComp` forwards `parent.rawSlots` (which is `EMPTY_OBJ` for slotless async
 * components like `GroupChat`, `TownStreetStrip`, `GroupTerritoryMap`, `GroupStarMap`),
 * `normalizeRawSlots(EMPTY_OBJ)` executes `rawSlotsOwnerMap.set(EMPTY_OBJ, getScopeOwner())`.
 *
 * Because `EMPTY_OBJ` is a module-global singleton that is never garbage-collected,
 * `rawSlotsOwnerMap` permanently retains unmounted `VaporComponentInstance`s and their
 * detached DOM subtrees / event listeners across view switches.
 */
export function patchVaporRawSlotsLeak(code) {
  if (typeof code !== "string" || !code.includes("rawSlotsOwnerMap")) return code;
  let out = code;
  out = out.replace(
    /function normalizeRawSlots\(rawSlots\)\s*\{\s*if \(!rawSlots\) return rawSlots;/,
    "function normalizeRawSlots(rawSlots) {\n\tif (!rawSlots || rawSlots === EMPTY_OBJ) return rawSlots;",
  );
  out = out.replace(
    /rawSlots\s*=\s*parent\.rawSlots\)/g,
    "rawSlots = parent.rawSlots === EMPTY_OBJ ? void 0 : parent.rawSlots)",
  );
  return out;
}

export function vaporLeakFixPlugin() {
  const esbuildPlugin = {
    name: "vega-vapor-raw-slots-leak-fix",
    setup(build) {
      build.onLoad({ filter: /@vue[\\/]runtime-vapor[\\/].*\.js$/ }, async (args) => {
        const contents = await readFile(args.path, "utf8");
        return { contents: patchVaporRawSlotsLeak(contents), loader: "js" };
      });
    },
  };

  return {
    name: "vega-vapor-raw-slots-leak-fix",
    enforce: "pre",
    config() {
      return {
        optimizeDeps: {
          esbuildOptions: {
            plugins: [esbuildPlugin],
          },
        },
      };
    },
    transform(code, id) {
      if (!/[\\/]@vue[\\/]runtime-vapor[\\/]/.test(id)) return null;
      const patched = patchVaporRawSlotsLeak(code);
      if (patched === code) return null;
      return { code: patched, map: null };
    },
  };
}
