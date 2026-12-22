/**
 * Runs one bench script against two built checkouts in turn and prints medians.
 *
 *   node bench/compare.mjs <baseline-root> <branch-root> <rounds> <script> [args...]
 *
 * Rounds alternate which side goes first. Every number in the script's JSON line is reported as
 * median [min-max] with the change in the median.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const [baseline, branch, rounds, script, ...args] = process.argv.slice(2);
const samples = { baseline: [], branch: [] };
const flatten = (value, prefix = '') =>
  Object.entries(value).flatMap(([key, inner]) =>
    typeof inner === 'object' ? flatten(inner, `${prefix}${key}.`) : [[prefix + key, inner]],
  );
function run(side) {
  const out = execFileSync(
    process.execPath,
    ['--expose-gc', join(import.meta.dirname, script), ...args],
    {
      env: { ...process.env, BENCH_ROOT: side === 'baseline' ? baseline : branch },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const line = out.split('\n').findLast((text) => text.startsWith('{'));
  samples[side].push(Object.fromEntries(flatten(JSON.parse(line))));
}
for (let round = 0; round < Number(rounds); round += 1) {
  for (const side of round % 2 === 0 ? ['baseline', 'branch'] : ['branch', 'baseline']) run(side);
}
const summary = (side, key) => {
  const sorted = samples[side].map((sample) => sample[key] ?? 0).sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted.at(-1) };
};
const show = ({ median, min, max }) => (min === max ? `${median}` : `${median} [${min}-${max}]`);
console.log(
  `\n${script} ${args.join(' ')} (${rounds} rounds)\n\n| metric | baseline | branch | change |\n|---|---|---|---|`,
);
const keys = new Set(
  [...samples.baseline, ...samples.branch].flatMap((sample) => Object.keys(sample)),
);
for (const key of keys) {
  if (typeof (samples.baseline[0][key] ?? samples.branch[0][key]) !== 'number') continue;
  const [before, after] = [summary('baseline', key), summary('branch', key)];
  const change = before.median
    ? `${(((after.median - before.median) / before.median) * 100).toFixed(1)}%`
    : '';
  console.log(`| ${key} | ${show(before)} | ${show(after)} | ${change} |`);
}
