/**
 * The keys service's public surface. The transport layer imports from here;
 * nothing outside this directory reaches into a file inside it.
 */

export type { KeyMutationKind } from "./mutations"
export type {
  CreateKeyBody,
  KeyListQuery,
  KeyScopeInput,
  RateLimitInput,
  UpdateKeyBody,
} from "./schemas"
export {
  createKeyBody,
  KEY_NAME_MAX_LENGTH,
  keyListQuery,
  keyScopeInput,
  rateLimitInput,
  updateKeyBody,
} from "./schemas"
export type { ResolvedScope, ScopeResolverDeps } from "./scope"
export { resolveScopeInput } from "./scope"
export type { KeyRequester, KeysService, KeysServiceDeps } from "./service"
export { createKeysService } from "./service"
export type {
  ApiKeyView,
  DeliveredKey,
  KeyRateLimitView,
  KeyScopeTargets,
  KeyScopeView,
  RevealedKey,
} from "./view"
export { toKeyView } from "./view"
