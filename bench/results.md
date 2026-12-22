# Performance sweep, December 2026

Baseline: `a27eeb2` (origin/main). Node 24, 8 shared cores. `render.mjs` drives the service, the Express adapter and an HTML root view over a response that serializes as Express does and sends nothing. The small page has three props; the list has 1,000 rows of ten fields. Baseline and branch run in turn, alternating which goes first: 7 rounds, median [min-max]. The numbers are server CPU per request, in microseconds, and exact counts of `JSON.stringify` calls.

| CPU per request | baseline | branch | change |
|---|---|---|---|
| First visit with SSR, list | 1840 [1760-1842] | 267 [264-283] | -85% |
| First visit with SSR, list, diagnostics on | 3042 [2802-3409] | 1491 [1438-1566] | -51% |
| First visit without SSR, list, diagnostics on | 3247 [2998-3500] | 2204 [2121-2429] | -32% |
| First visit with SSR, small page | 16.7 [16.3-18.5] | 15.1 [14.7-17.3] | -10%, ranges overlap |
| First visit without SSR, list | 2287 [2063-2474] | 2271 [2071-2438] | no better |
| First visit without SSR, small page | 12.5 [11.4-14.5] | 12.3 [11.9-12.9] | no better |
| Inertia request (XHR), list | 1487 [1448-1550] | 1593 [1456-1813] | no better, not touched |
| Inertia request (XHR), small page | 8.1 [6.8-8.6] | 7.3 [6.6-8.3] | no better, not touched |
| Partial reload that leaves the list out | 110 [107-112] | 113 [110-116] | no better, not touched |

| `JSON.stringify` calls per request | baseline | branch |
|---|---|---|
| SSR | 1 | 0 |
| SSR, diagnostics on | 2 | 1 |
| No SSR, diagnostics on | 2 | 1 |

**The SSR bundle is a stub** that returns fixed markup. A real one spends its own time rendering the component, usually more than all of the above, so the share of a whole SSR request that this saves is smaller than 85%. The saving itself, about 1.6 ms for this list, stays.

The bytes of every response, and `pageBytes`, are the same on both sides (`OUT=file` writes them for comparison).

## Tried and dropped

- Escaping the page JSON with one `replaceAll` per character: faster alone, no difference in a request, slower on small pages.
- Walking props with `Object.keys` instead of `Object.entries`: no difference.

## Already fine

- **Manifest and asset version**: read once at boot.
- **Client bundle**: minified and gzipped without its peer dependencies, the main entry is 1.7 KB, React 1.0 KB, Vue 1.2 KB, SSR hydration 0.3 KB. Nothing to win.

## Reproduce

```sh
node bench/compare.mjs <baseline> <branch> 7 render.mjs
```
