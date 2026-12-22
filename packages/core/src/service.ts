import { Logger } from '@nestjs/common';
import type { InertiaRequest, InertiaResponse } from './adapter/adapter.js';
import type { Manifest } from './asset/version.provider.js';
import {
  type InertiaRenderDiagnostic,
  inertiaRenderChannel,
  publishInertiaRender,
} from './diagnostics.js';
import { buildDiagnostic } from './diagnostics-builder.js';
import type { FlashData, FlashStore } from './flash/flash-store.js';
import { nullifyUndefined } from './helpers/nullify-undefined.js';
import { unpackDotKeys } from './helpers/set-nested.js';
import { validateLocationUrl } from './helpers/validate-location-url.js';
import { getMarkerKind, getMarkerMeta, getMarkerValue, isMarker, type Marker } from './markers.js';
import { markServerRendered } from './shell/mark-server-rendered.js';
import { pageJsonOf } from './shell/serialize-page.js';
import type { ShellParts } from './shell/shell.js';
import type { InertiaPages } from './types/registry.js';
import type { PageObject, Props, SharedInput, ShellRenderCtx, SsrStreamResult } from './types.js';

/** Sentinel to indicate a prop should be omitted from the output. */
const OMIT = Symbol('inertia.omit');

/**
 * Shared empty key list, returned when a partial-reload header is absent.
 * These lists are read-only at the use sites (only `.includes`), so a single
 * shared instance is safe and avoids per-request array allocation.
 */
const EMPTY_KEYS: string[] = [];

/**
 * True for the containers the nested marker resolver descends into: arrays and plain
 * objects (prototype `Object.prototype` or `null`). Everything else (Date, Map, class
 * instances with a `toJSON`, ORM entities) is a leaf, left for `JSON.stringify` to
 * serialize natively.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Returns true if the value contains any `always()` markers at any nesting depth. */
function containsAlwaysMarker(value: unknown): boolean {
  if (isMarker(value)) {
    return getMarkerKind(value as Marker) === 'always';
  }
  if (Array.isArray(value)) {
    for (const item of value) if (containsAlwaysMarker(item)) return true;
    return false;
  }
  if (isPlainObject(value)) {
    for (const k in value) if (containsAlwaysMarker(value[k])) return true;
  }
  return false;
}

/**
 * Adds to `holders` every array / plain object under `value` that has a marker
 * somewhere beneath it. Returns true when `value` is, or holds, a marker.
 */
function collectMarkerHolders(value: unknown, holders: Set<unknown>): boolean {
  if (isMarker(value)) return true;
  let found = false;
  if (Array.isArray(value)) {
    for (const item of value) if (collectMarkerHolders(item, holders)) found = true;
  } else if (isPlainObject(value)) {
    for (const k in value) if (collectMarkerHolders(value[k], holders)) found = true;
  }
  if (found) holders.add(value);
  return found;
}

/**
 * Applies the partial-reload sub-path filter to a marker-free value: leaves are kept
 * only when their path is listed or is a prefix of a listed path. With no filter the
 * value is returned as is.
 */
function filterBySubKeep(
  value: unknown,
  relPath: string,
  subKeep: string[] | null,
): unknown | typeof OMIT {
  if (subKeep === null) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const filtered = filterBySubKeep(item, relPath, subKeep);
      if (filtered !== OMIT) out.push(filtered);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k in value) {
      const filtered = filterBySubKeep(value[k], `${relPath}.${k}`, subKeep);
      if (filtered !== OMIT) out[k] = filtered;
    }
    return out;
  }
  const included = subKeep.some((k) => k === relPath || k.startsWith(`${relPath}.`));
  return included ? value : OMIT;
}

/**
 * Immutable per-(top-level-key) context threaded through the nested marker
 * resolver. `topKey`/`subKeep` scope the walk to one top-level prop; `isFullReload`
 * and `exceptOnceKeys` let a nested once() honor the same contract as a top-level
 * once() (resolve on a full reload unless the client already holds it fresh; on a
 * partial reload resolve only when its path is explicitly requested).
 */
interface NestedResolveContext {
  /** Top-level prop key — used to build full dot-paths (deferredProps / onceProps). */
  topKey: string;
  /**
   * Relative sub-path keep list (null = include all non-optional markers).
   * e.g. if top-level keep=["user.avatar"], subKeep=["avatar"] for the "user" object.
   */
  subKeep: string[] | null;
  /** Containers holding a marker somewhere beneath them (see {@link collectMarkerHolders}). */
  markerHolders: Set<unknown>;
  /** True when this is a full reload (no X-Inertia-Partial-Data). */
  isFullReload: boolean;
  /** Once cache keys the client already holds fresh (X-Inertia-Except-Once-Props). */
  exceptOnceKeys: string[];
  /** Mutable deferred-props sink (group → full dot-paths). */
  deferredProps: Record<string, string[]>;
  /** Mutable once-props metadata sink (cache key → { prop, expiresAt }). */
  onceProps: Record<string, { prop: string; expiresAt: number | null }>;
  /** Mutable rescued-props sink (full dot-paths of rescued deferred failures). */
  rescuedProps: string[];
  /** Reports a rescued deferred-prop failure (out-of-band, non-fatal). */
  reportRescue: (path: string, err: unknown) => void;
}

/** True when a child needs the async resolver: a marker, or a container holding one. */
function needsResolve(value: unknown, ctx: NestedResolveContext): boolean {
  return isMarker(value) || ctx.markerHolders.has(value);
}

/**
 * Recursively resolve a nested plain object, resolving markers at any depth with the
 * same semantics as the top-level resolver. Markers resolve one at a time, in key order.
 */
async function resolveNestedObjectValue(
  obj: Record<string, unknown>,
  ctx: NestedResolveContext,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const k in obj) {
    const v = obj[k];
    const resolved = needsResolve(v, ctx)
      ? await resolveNestedValueInner(v, k, ctx)
      : filterBySubKeep(v, k, ctx.subKeep);
    if (resolved !== OMIT) out[k] = resolved;
  }
  return out;
}

/**
 * Inner recursive resolver for a marker or a container known to hold one.
 *
 * @param value   Value to resolve
 * @param relPath Path relative to ctx.topKey (e.g. "profile.avatar" for user.profile.avatar)
 * @param ctx     Per-top-level-key resolution context
 */
async function resolveNestedValueInner(
  value: unknown,
  relPath: string,
  ctx: NestedResolveContext,
): Promise<unknown | typeof OMIT> {
  if (isMarker(value)) {
    return resolveMarker(value as Marker, relPath, ctx);
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const resolved = needsResolve(item, ctx)
        ? await resolveNestedValueInner(item, relPath, ctx)
        : filterBySubKeep(item, relPath, ctx.subKeep);
      if (resolved !== OMIT) out.push(resolved);
    }
    return out;
  }

  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k in obj) {
    const v = obj[k];
    const childPath = `${relPath}.${k}`;
    const resolved = needsResolve(v, ctx)
      ? await resolveNestedValueInner(v, childPath, ctx)
      : filterBySubKeep(v, childPath, ctx.subKeep);
    if (resolved !== OMIT) out[k] = resolved;
  }
  return out;
}

async function resolveMarker(
  marker: Marker,
  relPath: string,
  ctx: NestedResolveContext,
): Promise<unknown | typeof OMIT> {
  const kind = getMarkerKind(marker);
  // Full dot-path (as it would appear in X-Inertia-Partial-Data / -Except-Once-Props)
  const fullPath = `${ctx.topKey}.${relPath}`;

  if (kind === 'always') {
    return getMarkerValue(marker)();
  }

  if (kind === 'optional') {
    // subKeep === null: full reload — omit optional
    // subKeep !== null: partial reload — include only if relPath is listed
    if (ctx.subKeep?.includes(relPath)) {
      return getMarkerValue(marker)();
    }
    return OMIT;
  }

  if (kind === 'once') {
    // Mirror the top-level once() contract. The cache key defaults to the full
    // dot-path but can be overridden via once(fn, { key }).
    const meta = getMarkerMeta(marker) as { key?: string; expiresAt?: number | null };
    const onceKey = meta.key ?? fullPath;
    const expiresAt = meta.expiresAt ?? null;
    if (ctx.isFullReload) {
      // Full reload: announce the once prop; resolve unless the client reported it
      // already holds a fresh copy via X-Inertia-Except-Once-Props.
      ctx.onceProps[onceKey] = { prop: fullPath, expiresAt };
      if (!ctx.exceptOnceKeys.includes(onceKey)) return getMarkerValue(marker)();
      return OMIT;
    }
    // Partial reload: the except-once header is ignored. A once prop is treated
    // like any other cached prop — resent only when its exact path is requested
    // (a parent-only request does NOT pull it back down).
    if (ctx.subKeep?.includes(relPath)) {
      ctx.onceProps[onceKey] = { prop: fullPath, expiresAt };
      return getMarkerValue(marker)();
    }
    return OMIT;
  }

  if (kind === 'defer') {
    const meta = getMarkerMeta(marker) as { group: string; rescue?: boolean };
    if (ctx.subKeep !== null) {
      // Partial reload: resolve only if listed
      if (ctx.subKeep.includes(relPath)) {
        if (meta.rescue) {
          try {
            return await getMarkerValue(marker)();
          } catch (err) {
            ctx.rescuedProps.push(fullPath);
            ctx.reportRescue(fullPath, err);
            return OMIT;
          }
        }
        return getMarkerValue(marker)();
      }
      return OMIT;
    }
    // Full reload: register as deferred using full dot-path
    const group = meta.group;
    const existing = ctx.deferredProps[group];
    if (existing) existing.push(fullPath);
    else ctx.deferredProps[group] = [fullPath];
    return OMIT;
  }

  if (kind === 'merge') {
    // merge() at nested level: resolve the value. Merge METADATA (mergeProps /
    // matchOn) addresses top-level prop keys only — the X-Inertia merge headers
    // can't reference a nested path — so nested merge carries no metadata, by design.
    if (ctx.subKeep !== null && !ctx.subKeep.includes(relPath)) return OMIT;
    return getMarkerValue(marker)();
  }

  return OMIT;
}

export interface SsrModule {
  render(page: PageObject): Promise<{ head: string[]; body: string }>;
  renderToStream?: (page: PageObject) => SsrStreamResult | Promise<SsrStreamResult>;
}

export interface SsrLoader {
  load(): Promise<SsrModule | null>;
}

export interface InertiaServiceDeps {
  assetVersion: string;
  manifest: Manifest | null;
  ssrLoader: SsrLoader;
  rootViewRender: (ctx: ShellRenderCtx) => Promise<string>;
  /**
   * Optional streaming seam: render the shell split into head/tail around the
   * app body. Present only when the shell renderer supports splitting; absence
   * disables streaming (buffered SSR still works).
   */
  rootViewRenderToParts?: ((ctx: ShellRenderCtx) => Promise<ShellParts>) | undefined;
  /** Opt-in to progressive SSR streaming when the bundle exposes a streaming entry. */
  ssrStreaming?: boolean | undefined;
  moduleShare: SharedInput | undefined;
  featureShare: SharedInput | undefined;
  historyEncryptionDefault?: boolean;
  flashStore: FlashStore | undefined;
  diagnostics?: boolean | undefined;
  /** See `InertiaModuleOptions.propResolution`. Default `'parallel'`. */
  propResolution?: 'parallel' | 'sequential' | undefined;
}

/** What resolving props adds to the page, for one prop or for all of them. */
interface PropSink {
  finalProps: Props;
  deferredProps: Record<string, string[]>;
  rescuedProps: string[];
  mergeProps: string[];
  deepMergeProps: string[];
  prependProps: string[];
  matchPropsOn: Record<string, string | string[]>;
  onceProps: Record<string, { prop: string; expiresAt: number | null }>;
  scrollProps: NonNullable<PageObject['scrollProps']>;
  /** Diagnostics-only marker classification, filled only while a subscriber listens. */
  optionalKeys: string[];
  onceKeys: string[];
  excludedKeys: string[];
}

function createPropSink(): PropSink {
  return {
    finalProps: {},
    deferredProps: {},
    rescuedProps: [],
    mergeProps: [],
    deepMergeProps: [],
    prependProps: [],
    matchPropsOn: {},
    onceProps: {},
    scrollProps: {},
    optionalKeys: [],
    onceKeys: [],
    excludedKeys: [],
  };
}

/** One sink holding everything the given ones do, in their order. */
function joinPropSinks(sinks: PropSink[]): PropSink {
  const all = createPropSink();
  for (const sink of sinks) {
    Object.assign(all.finalProps, sink.finalProps);
    Object.assign(all.matchPropsOn, sink.matchPropsOn);
    Object.assign(all.onceProps, sink.onceProps);
    Object.assign(all.scrollProps, sink.scrollProps);
    for (const [group, keys] of Object.entries(sink.deferredProps)) {
      all.deferredProps[group] = [...(all.deferredProps[group] ?? []), ...keys];
    }
    all.rescuedProps.push(...sink.rescuedProps);
    all.mergeProps.push(...sink.mergeProps);
    all.deepMergeProps.push(...sink.deepMergeProps);
    all.prependProps.push(...sink.prependProps);
    all.optionalKeys.push(...sink.optionalKeys);
    all.onceKeys.push(...sink.onceKeys);
    all.excludedKeys.push(...sink.excludedKeys);
  }
  return all;
}

/**
 * Typed render overloads. When `InertiaPages` has been augmented by codegen,
 * calling `render('PageName', props)` constrains `props` to that page's
 * `ComponentProps` type. Without codegen, falls back to `Record<string, unknown>`.
 *
 * Uses interface-class declaration merging so the implementation signature
 * stays simple while callers get type safety.
 */
export interface InertiaService {
  render<K extends keyof InertiaPages>(
    component: K,
    props: InertiaPages[K] extends Record<string, unknown> ? InertiaPages[K] : Props,
  ): Promise<void>;
  render(component: string, props?: Props): Promise<void>;
}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: see above
export class InertiaService {
  private readonly logger = new Logger(InertiaService.name);
  private shared: SharedInput[] = [];
  private encryptHistoryFlag: boolean | undefined;
  private clearHistoryFlag = false;

  constructor(
    private readonly req: InertiaRequest,
    private readonly res: InertiaResponse,
    private readonly deps: InertiaServiceDeps,
  ) {}

  share(input: SharedInput): this {
    this.shared.push(input);
    return this;
  }

  /**
   * Flash general (non-error) data for the *next* request, Laravel/Rails-style.
   * The data is persisted via the configured `flashStore` and surfaced to the
   * client as the `flash` shared prop on the following render, then cleared.
   *
   * Supports both an object form and a key/value form:
   *
   * @example
   * await inertia.flash({ success: 'Saved!' });
   * await inertia.flash('status', 'profile-updated');
   *
   * No-ops (does not throw) when no `flashStore` is configured or the store does
   * not implement `writeFlash`.
   */
  async flash(data: FlashData): Promise<void>;
  async flash(key: string, value: unknown): Promise<void>;
  async flash(dataOrKey: FlashData | string, value?: unknown): Promise<void> {
    const store = this.deps.flashStore;
    if (!store?.writeFlash) return;
    const data: FlashData = typeof dataOrKey === 'string' ? { [dataOrKey]: value } : dataOrKey;
    try {
      await store.writeFlash(this.req.raw, data);
    } catch (err) {
      this.logger.warn(
        `FlashStore.writeFlash() threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Perform an Inertia redirect. For Inertia XHR requests, issues a 409 with
   * `X-Inertia-Location`; for plain browser visits, issues a 302 redirect.
   *
   * Only relative URLs (starting with `/`) or same-origin absolute URLs are
   * accepted. Absolute URLs pointing to a different host are rejected to prevent
   * open-redirect vulnerabilities.
   *
   * @param url Relative path (e.g. `/dashboard`) or same-origin absolute URL.
   * @throws Error when `url` is an absolute URL pointing to a different origin.
   */
  location(url: string): void {
    const safeUrl = validateLocationUrl(url);
    if (this.req.header('X-Inertia')) {
      this.res.status(409).setHeader('X-Inertia-Location', safeUrl).end();
    } else {
      this.res.status(302).setHeader('Location', safeUrl).end();
    }
  }

  encryptHistory(value = true): this {
    this.encryptHistoryFlag = value;
    return this;
  }

  clearHistory(): this {
    this.clearHistoryFlag = true;
    return this;
  }

  private async resolveShared(): Promise<Props> {
    const sources: SharedInput[] = [];
    if (this.deps.moduleShare !== undefined) sources.push(this.deps.moduleShare);
    if (this.deps.featureShare !== undefined) sources.push(this.deps.featureShare);
    sources.push(...this.shared);

    const out: Props = {};
    for (const s of sources) {
      const resolved = typeof s === 'function' ? await s(this.req) : s;
      Object.assign(out, resolved);
    }
    return out;
  }

  /**
   * Resolve every top-level prop, all at once unless the app asked for one at a time.
   *
   * When a factory throws, the others are waited for before its error is: a query still running
   * after the response has failed would outlive the request that owns its connection. The error
   * reported is the first in prop order.
   */
  private async resolveEntries(
    entries: Array<[string, unknown]>,
    resolve: (key: string, value: unknown) => Promise<PropSink>,
  ): Promise<PropSink[]> {
    const sinks: PropSink[] = [];
    if (this.deps.propResolution === 'sequential') {
      for (const [key, value] of entries) sinks.push(await resolve(key, value));
      return sinks;
    }
    const settled = await Promise.allSettled(entries.map(([key, value]) => resolve(key, value)));
    for (const outcome of settled) {
      if (outcome.status === 'rejected') throw outcome.reason;
      sinks.push(outcome.value);
    }
    return sinks;
  }

  async render(component: string, props: Props = {}): Promise<void> {
    // Diagnostics gate — captured once. Zero-cost when no telescope watcher is
    // subscribed (or when hard-disabled via `diagnostics: false`).
    const diagOn = this.deps.diagnostics !== false && inertiaRenderChannel.hasSubscribers;

    // Version mismatch check (short-circuit before any factory resolution)
    const clientVersion = this.req.header('X-Inertia-Version');
    if (
      this.req.method === 'GET' &&
      this.req.header('X-Inertia') &&
      clientVersion !== undefined &&
      clientVersion !== this.deps.assetVersion
    ) {
      this.res.status(409).setHeader('X-Inertia-Location', this.req.originalUrl).end();
      if (diagOn) {
        const page: PageObject = {
          component,
          props: {},
          url: this.req.originalUrl,
          version: this.deps.assetVersion,
        };
        publishInertiaRender(
          buildDiagnostic(
            page,
            {
              sharedKeys: [],
              optionalKeys: [],
              onceKeys: [],
              excludedKeys: [],
              isPartial: false,
              keep: null,
              exceptKeys: [],
              resetKeys: [],
              resetOnceKeys: [],
              exceptOnceKeys: [],
              clientVersion: clientVersion ?? null,
            },
            { ssr: false, statusCode: 409, versionMismatch: true },
            {
              req: this.req,
              isInertia: true,
              resolvedProps: undefined,
              assetVersion: this.deps.assetVersion,
              encryptHistory: false,
              clearHistory: false,
              pageBytes: 0,
            },
          ),
        );
      }
      return;
    }

    // Auto-resolve errors from FlashStore if configured and not provided in props
    if (this.deps.flashStore && props.errors === undefined) {
      try {
        const flashed = await this.deps.flashStore.read(this.req.raw);
        if (flashed && Object.keys(flashed).length > 0) {
          this.share({ errors: flashed });
        }
      } catch (err) {
        // Log the failure so developers can debug flash store issues,
        // but don't crash the request — errors stay {}
        this.logger.warn(
          `FlashStore.read() threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Auto-resolve general flash data (success/info/etc.) from FlashStore and
    // surface it as the `flash` shared prop. `readFlash` is expected to be
    // consume-once (Laravel/Rails semantics): reading it clears it so it is gone
    // on the following request. Only shared when the store implements readFlash
    // and the caller has not already provided an explicit `flash` prop.
    if (this.deps.flashStore?.readFlash && props.flash === undefined) {
      try {
        const flash = await this.deps.flashStore.readFlash(this.req.raw);
        if (flash !== undefined && flash !== null) {
          this.share({ flash });
        }
      } catch (err) {
        this.logger.warn(
          `FlashStore.readFlash() threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const sharedProps = await this.resolveShared();
    const rawProps: Props = { ...sharedProps, ...props };
    if (rawProps.errors === undefined) rawProps.errors = {};

    const partialComponent = this.req.header('X-Inertia-Partial-Component');
    const isPartial = partialComponent === component;
    const partialDataHeader = this.req.header('X-Inertia-Partial-Data');
    const keepList =
      isPartial && partialDataHeader ? partialDataHeader.split(',').filter(Boolean) : null;
    const keep = keepList && keepList.length > 0 ? keepList : null;

    const resetHeader = this.req.header('X-Inertia-Reset');
    const resetKeys = resetHeader ? resetHeader.split(',').filter(Boolean) : EMPTY_KEYS;

    // Once cache keys the client already holds fresh — server skips resolving them.
    const exceptOnceHeader = this.req.header('X-Inertia-Except-Once-Props');
    const exceptOnceKeys = exceptOnceHeader
      ? exceptOnceHeader.split(',').filter(Boolean)
      : EMPTY_KEYS;

    // Infinite-scroll merge direction: 'prepend' prepends new rows, otherwise append.
    const mergeIntent = this.req.header('X-Inertia-Infinite-Scroll-Merge-Intent');
    const scrollPrepend = mergeIntent === 'prepend';

    const exceptHeader = this.req.header('X-Inertia-Partial-Except');
    const exceptKeys =
      isPartial && exceptHeader ? exceptHeader.split(',').filter(Boolean) : EMPTY_KEYS;

    const reportRescue = (path: string, err: unknown): void => {
      this.logger.warn(
        `Deferred prop "${path}" failed to resolve and was rescued: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    };
    const sharedKeys = diagOn ? Object.keys(sharedProps) : [];

    // Each entry collects into its own sink, and the sinks are joined in prop order, so what
    // the page says does not depend on which factory finished first.
    const resolveEntry = async (key: string, value: unknown): Promise<PropSink> => {
      const sink = createPropSink();
      await collectEntry(key, value, sink);
      return sink;
    };
    const collectEntry = async (key: string, value: unknown, sink: PropSink): Promise<void> => {
      const {
        finalProps,
        deferredProps,
        rescuedProps,
        mergeProps,
        deepMergeProps,
        prependProps,
        matchPropsOn,
        onceProps,
        scrollProps,
        optionalKeys,
        onceKeys,
        excludedKeys,
      } = sink;
      if (exceptKeys.includes(key) && key !== 'errors') {
        if (diagOn) excludedKeys.push(key);
        return;
      }
      if (isMarker(value)) {
        const kind = getMarkerKind(value);
        if (kind === 'always') {
          finalProps[key] = await getMarkerValue(value)();
          return;
        }
        if (kind === 'optional') {
          if (diagOn) optionalKeys.push(key);
          if (keep?.includes(key)) {
            finalProps[key] = await getMarkerValue(value)();
          }
          return;
        }
        if (kind === 'once') {
          if (diagOn) onceKeys.push(key);
          const meta = getMarkerMeta(value) as { key?: string; expiresAt?: number | null };
          const onceKey = meta.key ?? key;
          const expiresAt = meta.expiresAt ?? null;
          if (keep) {
            // Partial reload: except-once header is ignored; resend only when the
            // prop is explicitly requested (ordinary cherry-picking otherwise).
            if (keep.includes(key)) {
              finalProps[key] = await getMarkerValue(value)();
              onceProps[onceKey] = { prop: key, expiresAt };
            }
            return;
          }
          // Full visit: always announce the once prop; resolve its value unless the
          // client reported (via X-Inertia-Except-Once-Props) it already holds a
          // fresh copy.
          onceProps[onceKey] = { prop: key, expiresAt };
          if (!exceptOnceKeys.includes(onceKey)) {
            finalProps[key] = await getMarkerValue(value)();
          }
          return;
        }
        if (kind === 'defer') {
          const meta = getMarkerMeta(value) as { group: string; rescue?: boolean };
          if (keep) {
            if (keep.includes(key)) {
              if (meta.rescue) {
                try {
                  finalProps[key] = await getMarkerValue(value)();
                } catch (err) {
                  rescuedProps.push(key);
                  reportRescue(key, err);
                }
              } else {
                finalProps[key] = await getMarkerValue(value)();
              }
            }
            return;
          }
          const group = meta.group;
          const existing = deferredProps[group];
          if (existing) existing.push(key);
          else deferredProps[group] = [key];
          return;
        }
        if (kind === 'merge') {
          const meta = getMarkerMeta(value) as {
            matchOn?: string | string[];
            deep?: boolean;
            prepend?: boolean;
          };
          if (keep && !keep.includes(key) && key !== 'errors') return;
          const resolved = await getMarkerValue(value)();
          finalProps[key] = resolved;
          // Suppress merge metadata if key is in X-Inertia-Reset
          if (!resetKeys.includes(key)) {
            if (meta.prepend) prependProps.push(key);
            else if (meta.deep) deepMergeProps.push(key);
            else mergeProps.push(key);
          }
          if (meta.matchOn !== undefined) matchPropsOn[key] = meta.matchOn;
          return;
        }
        if (kind === 'scroll') {
          // Like a normal prop on partial reloads: cherry-picked by `keep`.
          if (keep && !keep.includes(key) && key !== 'errors') return;
          const meta = getMarkerMeta(value) as {
            pageName?: string;
            matchOn?: string | string[];
            defer?: boolean;
            group?: string;
          };
          const isReset = resetKeys.includes(key);
          // On reset the client discards its cache, so the inner data array is sent
          // unlabeled (a plain replace); otherwise it is labeled for merge/prepend so
          // the client knows how to combine it. The label is emitted even for a
          // deferred scroll's announcement (full visit), per the protocol.
          const labelData = (): void => {
            if (isReset) return;
            const dataPath = `${key}.data`;
            if (scrollPrepend) prependProps.push(dataPath);
            else mergeProps.push(dataPath);
            if (meta.matchOn !== undefined) matchPropsOn[dataPath] = meta.matchOn;
          };

          // Deferred scroll on a full visit: announce + label, but ship no value
          // or cursor until the follow-up partial reload resolves it.
          if (meta.defer && !keep) {
            const group = meta.group ?? 'default';
            const existing = deferredProps[group];
            if (existing) existing.push(key);
            else deferredProps[group] = [key];
            labelData();
            return;
          }

          const resolved = (await getMarkerValue(value)()) as Record<string, unknown>;
          finalProps[key] = resolved;
          const pageName =
            meta.pageName ?? (typeof resolved?.pageName === 'string' ? resolved.pageName : 'page');
          scrollProps[key] = {
            pageName,
            currentPage: resolved?.currentPage ?? null,
            nextPage: resolved?.nextPage ?? null,
            previousPage: resolved?.previousPage ?? null,
            reset: isReset,
          };
          labelData();
          return;
        }
      }

      // Non-marker branch: filter by top-level key OR dot-path prefix, then resolve
      // A key passes if:
      //   (a) no partial filter (keep is null), OR
      //   (b) errors key (always included), OR
      //   (c) exact match in keep list, OR
      //   (d) a keep entry is a dot-path starting with this key (e.g. keep=["user.avatar"] passes key="user")
      //   (e) value contains a nested always() marker (always() must resolve regardless of partial filter)
      const hasNestedKeepPath = keep?.some((k) => k.startsWith(`${key}.`)) ?? false;
      // Markers are always objects, so primitives/null can never contain an
      // always() marker — skip the recursive scan for them.
      const hasNestedAlways =
        keep && typeof value === 'object' && value !== null ? containsAlwaysMarker(value) : false;
      if (
        keep &&
        !keep.includes(key) &&
        key !== 'errors' &&
        !hasNestedKeepPath &&
        !hasNestedAlways
      ) {
        if (diagOn) excludedKeys.push(key);
        return;
      }

      let resolved: unknown = value;
      if (typeof value === 'function') {
        resolved = await (value as () => unknown | Promise<unknown>)();
      }

      // v3: recursively resolve nested markers inside plain objects/arrays.
      // Build a "sub-keep" list: for paths like "user.avatar", when processing key="user",
      // pass "avatar" as the sub-path so the nested resolver knows what to include.
      // null means "include everything (no filter)", [] would mean include nothing.
      let nestedKeep: string[] | null = null;
      if (keep !== null) {
        if (keep.includes(key)) {
          // Exact match: include all children (null = unfiltered)
          nestedKeep = null;
        } else {
          // Only dot-path sub-entries are in keep; filter children accordingly
          nestedKeep = keep
            .filter((k) => k.startsWith(`${key}.`))
            .map((k) => k.slice(key.length + 1));
        }
      }

      if (isPlainObject(resolved)) {
        // Walk the object only when it holds a marker or a sub-path filter applies.
        const markerHolders = new Set<unknown>();
        collectMarkerHolders(resolved, markerHolders);
        if (markerHolders.size > 0 || nestedKeep !== null) {
          resolved = await resolveNestedObjectValue(resolved, {
            topKey: key,
            subKeep: nestedKeep,
            markerHolders,
            isFullReload: keep === null,
            exceptOnceKeys,
            deferredProps,
            onceProps,
            rescuedProps,
            reportRescue,
          });
        }
      }

      finalProps[key] = resolved;
    };

    const {
      finalProps,
      deferredProps,
      rescuedProps,
      mergeProps,
      deepMergeProps,
      prependProps,
      matchPropsOn,
      onceProps,
      scrollProps,
      optionalKeys,
      onceKeys,
      excludedKeys,
    } = joinPropSinks(await this.resolveEntries(Object.entries(rawProps), resolveEntry));

    // Dot-notation unpacking (top-level keys with '.')
    const unpackedProps = unpackDotKeys(finalProps);

    // undefined → null wire conversion
    const wireProps = nullifyUndefined(unpackedProps);

    const page: PageObject = {
      component,
      props: wireProps,
      url: this.req.originalUrl,
      version: this.deps.assetVersion,
    };
    if (Object.keys(deferredProps).length > 0) page.deferredProps = deferredProps;
    if (mergeProps.length > 0) page.mergeProps = mergeProps;
    if (deepMergeProps.length > 0) page.deepMergeProps = deepMergeProps;
    if (prependProps.length > 0) page.prependProps = prependProps;
    if (Object.keys(matchPropsOn).length > 0) page.matchPropsOn = matchPropsOn;
    if (Object.keys(onceProps).length > 0) page.onceProps = onceProps;
    if (rescuedProps.length > 0) page.rescuedProps = rescuedProps;
    if (Object.keys(scrollProps).length > 0) page.scrollProps = scrollProps;
    // v3: only emit encryptHistory / clearHistory when truthy
    const encryptHistory =
      this.encryptHistoryFlag !== undefined
        ? this.encryptHistoryFlag
        : (this.deps.historyEncryptionDefault ?? false);
    if (encryptHistory) page.encryptHistory = true;
    if (this.clearHistoryFlag) page.clearHistory = true;

    const isInertia = !!this.req.header('X-Inertia');

    // Publish one diagnostic per response (XHR path). The page is serialized once:
    // `pageBytes` is measured on the same string the response sends. `resolvedProps`
    // is passed BY REFERENCE so telescope's redactBounded clips/masks it.
    if (isInertia) {
      this.res.setHeader('X-Inertia', 'true').setHeader('Vary', 'X-Inertia');
      if (diagOn) {
        const serialized = JSON.stringify(page);
        publishInertiaRender(
          this.buildRenderDiagnostic(page, sharedKeys, {
            isPartial,
            keep,
            exceptKeys,
            resetKeys,
            resetOnceKeys: [],
            exceptOnceKeys,
            optionalKeys,
            onceKeys,
            excludedKeys,
            clientVersion: clientVersion ?? null,
            encryptHistory,
            ssr: false,
            pageBytes: Buffer.byteLength(serialized, 'utf8'),
          }),
        );
        this.res.json(page, serialized);
        return;
      }
      this.res.json(page);
      return;
    }

    const ssrModule = await this.deps.ssrLoader.load();

    // Streaming SSR path: enabled, bundle exposes a streaming entry, and the
    // shell renderer can split into head/tail. Falls through to buffered SSR
    // otherwise so behaviour is identical when any prerequisite is missing.
    const canStream =
      this.deps.ssrStreaming === true &&
      typeof ssrModule?.renderToStream === 'function' &&
      typeof this.deps.rootViewRenderToParts === 'function';

    if (canStream) {
      // `ssrModule` and `rootViewRenderToParts` are narrowed by `canStream`.
      const renderToStream = ssrModule.renderToStream as NonNullable<SsrModule['renderToStream']>;
      const renderToParts = this.deps.rootViewRenderToParts as NonNullable<
        InertiaServiceDeps['rootViewRenderToParts']
      >;
      const streamed = await this.tryStream(page, renderToStream, renderToParts);
      if (streamed) {
        if (diagOn) {
          publishInertiaRender(
            this.buildRenderDiagnostic(page, sharedKeys, {
              isPartial,
              keep,
              exceptKeys,
              resetKeys,
              resetOnceKeys: [],
              exceptOnceKeys,
              optionalKeys,
              onceKeys,
              excludedKeys,
              clientVersion: clientVersion ?? null,
              encryptHistory,
              ssr: true,
            }),
          );
        }
        return;
      }
      // Streaming failed before any byte was written → fall back to buffered SSR.
    }

    const ssr = ssrModule ? await ssrModule.render(page) : null;
    const html = await this.deps.rootViewRender({
      page,
      ssr,
      manifest: this.deps.manifest,
      assetVersion: this.deps.assetVersion,
      ctx: { req: this.req.raw, res: this.res.raw },
    });
    // SSR/HTML path: publish after `ssr` is known so the flag is accurate. The page is
    // measured only inside this guard, on the JSON the root view printed when it did.
    if (diagOn) {
      publishInertiaRender(
        this.buildRenderDiagnostic(page, sharedKeys, {
          isPartial,
          keep,
          exceptKeys,
          resetKeys,
          resetOnceKeys: [],
          exceptOnceKeys,
          optionalKeys,
          onceKeys,
          excludedKeys,
          clientVersion: clientVersion ?? null,
          encryptHistory,
          ssr: ssr !== null,
        }),
      );
    }
    this.res.setHeader('Vary', 'X-Inertia').html(html);
  }

  /**
   * Stream the SSR response progressively: render the shell head (with the SSR
   * head fragments), flush it, pipe the bundle's app HTML, then write the shell
   * tail and end. Returns `true` on success; returns `false` (without writing
   * anything) when the stream cannot be started so the caller can fall back to
   * buffered SSR. Once the first byte is written, a mid-stream error can no
   * longer fall back — it ends the (partial) response.
   */
  private async tryStream(
    page: PageObject,
    renderToStream: NonNullable<SsrModule['renderToStream']>,
    renderToParts: NonNullable<InertiaServiceDeps['rootViewRenderToParts']>,
  ): Promise<boolean> {
    let streamResult: SsrStreamResult;
    let parts: ShellParts;
    try {
      streamResult = await renderToStream(page);
      parts = await renderToParts({
        page,
        ssr: { head: streamResult.head ?? [], body: '' },
        manifest: this.deps.manifest,
        assetVersion: this.deps.assetVersion,
        ctx: { req: this.req.raw, res: this.res.raw },
      });
    } catch (err) {
      // Nothing written yet — safe to fall back to buffered SSR.
      this.logger.warn(
        `SSR streaming setup failed, falling back to buffered SSR: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }

    this.res.setHeader('Vary', 'X-Inertia');
    const sink = this.res.htmlStream(parts.head);

    return new Promise<boolean>((resolvePromise) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        sink.end(parts.tail);
        resolvePromise(true);
      };
      // Bridge the bundle's writable: the bundle writes app HTML; when it ends
      // its stream we append the shell tail and close the response. We never let
      // the bundle close the real response directly.
      //
      // The first chunk carries the `#app` mount opening tag, so it is run through
      // markServerRendered() to guarantee the streamed mount carries
      // data-server-rendered="true" — keeping streaming output byte-identical to
      // the buffered SSR path (where the renderer marks the body).
      let firstChunk = true;
      const toStr = (chunk: string | Uint8Array): string => {
        const s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        if (!firstChunk) return s;
        firstChunk = false;
        return markServerRendered(s);
      };
      const writable = {
        write: (chunk: string | Uint8Array): boolean => sink.write(toStr(chunk)),
        end: (chunk?: string | Uint8Array): void => {
          if (chunk !== undefined) {
            sink.write(toStr(chunk));
          }
          finish();
        },
      };
      try {
        streamResult.pipe(writable);
      } catch (err) {
        // Mid-stream failure after head was flushed: we cannot fall back, so end
        // the response with the tail to keep the document well-formed.
        this.logger.warn(
          `SSR stream pipe threw after head flush: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        finish();
      }
    });
  }

  /**
   * Builds the full `InertiaRenderDiagnostic` for a 200 response, delegating the
   * payload shape to the pure {@link buildDiagnostic}. Only called when the
   * diagnostics gate is open. `resolvedProps` is the live wire-props object
   * (`page.props`) passed by reference — telescope's recorder redacts/clips it.
   */
  private buildRenderDiagnostic(
    page: PageObject,
    sharedKeys: string[],
    meta: {
      isPartial: boolean;
      keep: string[] | null;
      exceptKeys: string[];
      resetKeys: string[];
      resetOnceKeys: string[];
      exceptOnceKeys: string[];
      optionalKeys: string[];
      onceKeys: string[];
      excludedKeys: string[];
      clientVersion: string | null;
      encryptHistory: boolean;
      ssr: boolean;
      /** Byte length of the serialized page, when the caller already has it. */
      pageBytes?: number;
    },
  ): InertiaRenderDiagnostic {
    return buildDiagnostic(
      page,
      {
        sharedKeys,
        optionalKeys: meta.optionalKeys,
        onceKeys: meta.onceKeys,
        excludedKeys: meta.excludedKeys,
        isPartial: meta.isPartial,
        keep: meta.keep,
        exceptKeys: meta.exceptKeys,
        resetKeys: meta.resetKeys,
        resetOnceKeys: meta.resetOnceKeys,
        exceptOnceKeys: meta.exceptOnceKeys,
        clientVersion: meta.clientVersion,
      },
      { ssr: meta.ssr, statusCode: 200, versionMismatch: false },
      {
        req: this.req,
        isInertia: !!this.req.header('X-Inertia'),
        resolvedProps: page.props,
        assetVersion: this.deps.assetVersion,
        encryptHistory: meta.encryptHistory,
        clearHistory: this.clearHistoryFlag,
        pageBytes: meta.pageBytes ?? Buffer.byteLength(pageJsonOf(page), 'utf8'),
      },
    );
  }
}
