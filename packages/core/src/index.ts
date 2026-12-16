export const VERSION = '3.0.2';
export type { CsrfGuardOptions } from './csrf/csrf.guard.js';
export { CsrfGuard } from './csrf/csrf.guard.js';
export type { CsrfCookieOptions } from './csrf/csrf-cookie.interceptor.js';
export { CsrfCookieInterceptor, rotateCsrfToken } from './csrf/csrf-cookie.interceptor.js';
export { generateCsrfToken, timingSafeEqualSafe, verifyCsrfToken } from './csrf/csrf-token.js';
export { INERTIA_RENDER_COMPONENT } from './decorator/inertia.decorator.js';
export { INERTIA_USE_SCOPE, UseInertia } from './decorator/use-inertia.decorator.js';
export type { InertiaRenderDiagnostic } from './diagnostics.js';
export { inertiaRenderChannel, publishInertiaRender } from './diagnostics.js';
export {
  InertiaServiceNotAvailableException,
  InvalidCsrfTokenException,
  InvalidInertiaConfigException,
  MissingCookieDepException,
  MissingTemplateEngineDepException,
  UnsupportedRootViewExtensionException,
} from './errors/exceptions.js';
export type { FlashData, FlashErrors, FlashStore } from './flash/flash-store.js';
export { ErrorBagInterceptor } from './interceptor/error-bag.interceptor.js';
export { RedirectInterceptor } from './interceptor/redirect.interceptor.js';
export { InertiaRenderInterceptor } from './interceptor/render.interceptor.js';
export { Inertia } from './markers.js';
export { InertiaMiddleware } from './middleware/express.middleware.js';
export { MethodSpoofMiddleware } from './middleware/method-spoof.middleware.js';
export { InertiaModule } from './module.js';
export { InertiaService } from './service.js';
export type { ShellRenderer } from './shell/shell.js';
export {
  featureToken,
  INERTIA_ASSET_VERSION,
  INERTIA_DEFAULT_SCOPE,
  INERTIA_FEATURE_OPTIONS,
  INERTIA_MANIFEST,
  INERTIA_MODULE_OPTIONS,
} from './tokens.js';
export type {
  InertiaPages,
  InertiaRegistry,
  InertiaSharedProps,
  PageProps,
  RegistryRoutes,
} from './types/registry.js';
export type {
  InertiaFeatureAsyncOptions,
  InertiaFeatureOptions,
  InertiaModuleAsyncOptions,
  InertiaModuleOptions,
  InertiaOptionsFactory,
  InertiaValidationOptions,
  PageObject,
  Props,
  RootView,
  RootViewFn,
  SharedFactory,
  SharedInput,
  ShellRenderCtx,
  SsrOptions,
  SsrResult,
  SsrRetryOptions,
  SsrStreamResult,
  SsrWritable,
  ViteOptions,
} from './types.js';
export {
  flattenValidationErrors,
  inertiaValidationExceptionFactory,
} from './validation/exception-factory.js';
export type { ExtractOptions } from './validation/extract-field-errors.js';
export { extractFieldErrors } from './validation/extract-field-errors.js';
export { InertiaValidationFilter } from './validation/inertia-validation.filter.js';

declare global {
  namespace Express {
    interface Request {
      inertia: import('./service.js').InertiaService;
    }
  }
}
