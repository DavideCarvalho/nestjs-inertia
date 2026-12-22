// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand, never a turbo task
/**
 * What one render costs the server, per kind of request.
 *
 *   BENCH_ROOT=/path/to/checkout node bench/render.mjs
 *
 * Drives the checkout's own source through its real Express adapter and root-view renderer, over a response
 * that serializes as Express does and sends nothing. Prints one JSON line: microseconds of CPU per
 * request and `JSON.stringify` calls per request.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.NODE_ENV = 'production';
const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const core = join(root, 'packages/core');
const esbuild = createRequire(createRequire(join(core, 'package.json')).resolve('tsup'))('esbuild');
mkdirSync(join(core, 'node_modules/.bench'), { recursive: true });
const bundle = join(core, `node_modules/.bench/core-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export { InertiaService } from './src/service.ts';
      export { expressAdapter } from './src/adapter/express.ts';
      export { FileBasedShellRenderer } from './src/shell/file-shell.renderer.ts';
      export { inertiaRenderChannel } from './src/diagnostics.ts';`,
    resolveDir: core,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outfile: bundle,
});
const { InertiaService, expressAdapter, FileBasedShellRenderer, inertiaRenderChannel } =
  await import(pathToFileURL(bundle).href);
rmSync(bundle);

const directory = mkdtempSync(join(tmpdir(), 'inertia-bench-'));
const view = join(directory, 'root.html');
writeFileSync(
  view,
  `<!doctype html><html><head><meta charset="utf-8">@inertiaHead @vite('src/main.tsx')</head><body>@inertia</body></html>`,
);
const shell = new FileBasedShellRenderer(view);
const manifest = { 'src/main.tsx': { file: 'assets/main-abc.js', css: ['assets/main-abc.css'] } };

const rows = (count) =>
  Array.from({ length: count }, (_, id) => ({
    id,
    name: `User ${id}`,
    email: `user${id}@example.com`,
    avatar: `https://cdn.example.com/avatars/${id % 50}/${id}.png`,
    bio: id % 5 === 0 ? '<b>Hello</b> & welcome' : 'Plain text, nothing to escape in it',
    createdAt: new Date(1_700_000_000_000 + id),
    active: id % 2 === 0,
    score: id * 1.5,
    team: { id: id % 10, name: `Team ${id % 10}` },
    note: id % 3 === 0 ? undefined : 'x',
  }));
const pages = {
  small: () => ({
    user: { id: 1, name: 'Ana', roles: ['admin'] },
    stats: { a: 1, b: 2 },
    title: 'Home',
  }),
  list: ((data) => () => ({ users: { data, meta: { page: 1, total: 1000 } }, title: 'Users' }))(
    rows(1000),
  ),
};
const ssrBody = `<div id="app" data-page="app">${'<p>rendered on the server</p>'.repeat(300)}</div>`;
const ssr = { render: async () => ({ head: ['<title>Users</title>'], body: ssrBody }) };

const stringify = JSON.stringify;
let calls = 0;
JSON.stringify = (...args) => {
  calls += 1;
  return stringify(...args);
};

function request(headers) {
  return {
    method: 'GET',
    originalUrl: '/users',
    url: '/users',
    headers,
    header: (name) => headers[name.toLowerCase()],
  };
}
function response() {
  const headers = {};
  const res = {
    statusCode: 200,
    headersSent: false,
    sent: '',
    app: { get: () => undefined },
    status: () => res,
    setHeader: (name, value) => {
      headers[name] = value;
      return res;
    },
    getHeader: (name) => headers[name],
    send: (body) => {
      res.sent = body;
      return res;
    },
    json: (body) => res.send(JSON.stringify(body)),
    end: () => undefined,
  };
  return res;
}
const once = async (page, headers, module) => {
  const res = response();
  const service = new InertiaService(
    expressAdapter.adaptRequest(request(headers)),
    expressAdapter.adaptResponse(res),
    {
      assetVersion: 'v1',
      manifest,
      ssrLoader: { load: async () => module },
      rootViewRender: (ctx) => shell.render(ctx),
      moduleShare: () => ({ auth: { user: null } }),
      featureShare: undefined,
      flashStore: undefined,
    },
  );
  await service.render('Users/Index', page());
  return res.sent;
};

const XHR = { 'x-inertia': 'true', 'x-inertia-version': 'v1' };
const PARTIAL = {
  ...XHR,
  'x-inertia-partial-component': 'Users/Index',
  'x-inertia-partial-data': 'title',
};
/** Factories that wait as a query does: 5 of 20 ms. */
const waiting = () =>
  Object.fromEntries(
    Array.from({ length: 5 }, (_, index) => [
      `prop${index}`,
      () => new Promise((resolve) => setTimeout(resolve, 20, index)),
    ]),
  );
const cases = {
  htmlSmall: [pages.small, {}, null],
  htmlList: [pages.list, {}, null],
  ssrSmall: [pages.small, {}, ssr],
  ssrList: [pages.list, {}, ssr],
  xhrSmall: [pages.small, XHR, null],
  xhrList: [pages.list, XHR, null],
  partialList: [pages.list, PARTIAL, null],
};
const result = {};
const outputs = {};
async function measure(name, args, budgetMs) {
  for (let index = 0; index < 200; index += 1) await once(...args);
  const until = performance.now() + budgetMs;
  let count = 0;
  calls = 0;
  const cpu = process.cpuUsage();
  while (performance.now() < until) {
    for (let index = 0; index < 10; index += 1) await once(...args);
    count += 10;
  }
  const used = process.cpuUsage(cpu);
  result[name] = {
    cpuUs: Math.round(((used.user + used.system) / count) * 10) / 10,
    stringify: calls / count,
  };
}
for (const [name, args] of Object.entries(cases)) {
  outputs[name] = await once(...args);
  await measure(name, args, 500);
}
const latencies = [];
for (let round = 0; round < 15; round += 1) {
  const start = performance.now();
  await once(waiting, XHR, null);
  latencies.push(performance.now() - start);
}
result.fiveQueries = {
  latencyMs: Math.round(latencies.sort((a, b) => a - b)[7] * 10) / 10,
};
const seen = [];
inertiaRenderChannel.subscribe((message) => {
  seen[0] = message;
});
for (const name of ['htmlList', 'ssrList', 'xhrList']) {
  await measure(`${name}Diagnostics`, cases[name], 500);
  outputs[`${name}Diagnostics`] = String((seen[0].payload ?? seen[0]).pageBytes);
}
rmSync(directory, { recursive: true });
if (process.env.OUT) writeFileSync(process.env.OUT, stringify(outputs, null, 1));
console.log(stringify(result));
