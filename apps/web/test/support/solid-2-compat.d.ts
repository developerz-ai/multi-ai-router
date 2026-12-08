/**
 * Ambient compatibility surface for specifiers that Solid 2 no longer ships.
 * The test preload (`solid-plugin.ts`) rewrites them at runtime, so the
 * unchanged component suites keep their 1.x imports. TypeScript resolves the
 * original specifiers before that rewrite.
 *
 * Only removed specifiers are declared here. Augmentations of modules that
 * still exist live in a separate, non-ambient module file: an ambient
 * `declare module "solid-js"` would replace, not extend, the real types.
 * `@solidjs/router` 2.0.1 exists and no longer exports `Router`, `Route`, `A`
 * or `MemoryRouter`; the preload sends those imports to
 * `test/support/router-v1-compat`, and `solid-2-augment.d.ts` types them as that
 * adapter's exports. Nothing is declared for them here, because declaring the
 * removed names against the live module would type the removed v1 surface as if
 * the package still had it.
 */

declare module "solid-js/web" {
  export * from "@solidjs/web"
}

declare module "solid-js/store" {
  export * from "solid-js"
}

declare module "@solidjs/babel-plugin" {
  import type { PluginAPI, PluginObject } from "@babel/core"

  const solidPlugin: (api: PluginAPI, options: object, dirname: string) => PluginObject
  export default solidPlugin
}
