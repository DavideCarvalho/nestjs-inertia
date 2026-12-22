import { describe, expect, it } from 'vitest';
import { Inertia } from '../src/markers.js';
import { InertiaService } from '../src/service.js';
import { fakeRequest } from './helpers/fake-request.js';
import { fakeResponse } from './helpers/fake-response.js';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function setup(propResolution?: 'parallel' | 'sequential') {
  const sent: unknown[] = [];
  const res = fakeResponse();
  res.json = (body: unknown) => {
    sent.push(body);
  };
  const service = new InertiaService(fakeRequest({ headers: { 'x-inertia': 'true' } }), res, {
    assetVersion: 'v1',
    manifest: null,
    ssrLoader: { load: async () => null },
    rootViewRender: async () => '',
    moduleShare: undefined,
    featureShare: undefined,
    flashStore: undefined,
    propResolution,
  });
  const state = { running: 0, most: 0, finished: [] as string[] };
  const factory =
    (name: string, ms: number, fail = false) =>
    async () => {
      state.running += 1;
      state.most = Math.max(state.most, state.running);
      await wait(ms);
      state.running -= 1;
      state.finished.push(name);
      if (fail) throw new Error(name);
      return name;
    };
  return { service, sent, state, factory };
}

/** Later props finish first, so order can only come from the page's own rules. */
const mixed = (factory: ReturnType<typeof setup>['factory']) => ({
  plain: factory('plain', 12),
  always: Inertia.always(factory('always', 10)),
  tags: Inertia.merge(factory('tags', 8)),
  comments: Inertia.defer(factory('comments', 1), 'side'),
  posts: Inertia.merge(factory('posts', 4)),
  views: Inertia.defer(factory('views', 1), 'side'),
  plans: Inertia.once(factory('plans', 1)),
});

describe('prop resolution', () => {
  it('starts every factory at once by default', async () => {
    const { service, state, factory } = setup();
    await service.render('Page', mixed(factory));
    expect(state.most).toBe(5);
    expect(state.finished[0]).toBe('plans');
  });

  it('runs one at a time, in prop order, when asked to', async () => {
    const { service, state, factory } = setup('sequential');
    await service.render('Page', mixed(factory));
    expect(state.most).toBe(1);
    expect(state.finished).toEqual(['plain', 'always', 'tags', 'posts', 'plans']);
  });

  it('sends the same page either way, metadata order included', async () => {
    const pages = [];
    for (const mode of ['parallel', 'sequential'] as const) {
      const { service, sent, factory } = setup(mode);
      await service.render('Page', mixed(factory));
      pages.push(JSON.stringify(sent[0]));
    }
    expect(pages[0]).toBe(pages[1]);
    expect(JSON.parse(pages[0] ?? '')).toMatchObject({
      mergeProps: ['tags', 'posts'],
      deferredProps: { side: ['comments', 'views'] },
    });
  });

  it('throws the first failure in prop order, once nothing is still running', async () => {
    const { service, state, factory } = setup();
    await expect(
      service.render('Page', {
        slow: factory('slow', 15),
        first: factory('first', 8, true),
        second: factory('second', 1, true),
      }),
    ).rejects.toThrow('first');
    expect(state.running).toBe(0);
    expect(state.finished).toContain('slow');
  });
});
