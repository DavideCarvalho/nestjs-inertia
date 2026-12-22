# Next major: breaking performance change

Built on `perf/2026-12`, and compared with it. Same machine and method as `results.md`: 5 interleaved rounds, median [min-max].

| | `perf/2026-12` | this branch | change |
|---|---|---|---|
| Time to render a page whose 5 props each wait 20 ms | 101.5 ms [101.3-101.6] | 20.5 ms [20.3-20.5] | -80% |
| CPU, Inertia request, small page | 7.3 µs [6.8-8.1] | 11.2 µs [10.5-12.6] | +3.9 µs |
| CPU, first visit, small page | 12.5 µs [10.9-13] | 18.9 µs [15.4-19.3] | +6.4 µs |
| CPU, first visit with SSR, small page | 15 µs [14.2-16.9] | 20.4 µs [20.2-21.1] | +5.4 µs |
| CPU, partial reload that leaves a 1,000-row list out | 110 µs [106-113] | 121 µs [114-123] | +11 µs |

A few microseconds more per request buy the wait of every prop but the slowest. List pages show no clear change.

## Breaking change

**Prop factories run at the same time.** They used to run one at a time, in prop order. The page is the same byte for byte: values, merge, deferred, once and scroll metadata are joined in prop order. What changes is what the factories see of each other:

- Factories that share one request-scoped MikroORM `EntityManager`, one transaction or one connection now use it concurrently, which is not safe.
- A factory that relies on an earlier one having finished no longer can.
- After a failure the others still run to the end, and the first failure in prop order is the one reported. Before, factories after the failed one never started.
- One render can take several connections from a pool at once.

*Migration:* set `propResolution: 'sequential'` in `InertiaModule.forRoot()` (and in each `forFeature` scope) to keep the old behaviour. Do this first in any app that uses a request-scoped `EntityManager`.

Shared props, the flash store and markers nested inside one prop still resolve one at a time.
