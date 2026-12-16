/* v8 ignore next 6 -- re-exports are not branches */

export type { PrefetchOptions } from '../shared/prefetch-types.js';
export type {
  DeferredPropKey,
  DeferredProps,
  WhenVisibleProps,
} from './deferred.js';
export { Deferred, WhenVisible } from './deferred.js';
export type { LinkProps } from './link.js';
export { Link } from './link.js';
export type { InertiaRouteProviderProps } from './provider.js';
export { InertiaRouteProvider, useInertiaRoutes } from './provider.js';
export type { InertiaPageProps } from './use-typed-form.js';
export { useForm } from './use-typed-form.js';
export type {
  CacheFor,
  PollControlOptions,
  PrefetchRouteOptions,
  TypedPollOptions,
} from './use-typed-poll.js';
export { prefetchRoute, useTypedPoll } from './use-typed-poll.js';
export { useTypedReload } from './use-typed-reload.js';
