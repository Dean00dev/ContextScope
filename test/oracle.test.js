// Gates G-2 and G-3 from docs/BLAST_RADIUS.md.
// ORACLE_SEEDS (default 12) sets how many random repositories each runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AGENT_LIST } from '../src/constants.js';
import { effectiveText, explain } from '../src/analyze.js';
import { blastRadius } from '../src/blast.js';
import { treeView } from '../src/git.js';
import { fsView } from '../src/view.js';
import { checkout, randomRepo, trackedPaths } from './support/random-repo.js';

const SEEDS = Number(process.env.ORACLE_SEEDS ?? 12);
const FIRST_SEED = Number(process.env.ORACLE_FIRST_SEED ?? 1);
const EXTRA_TARGETS = [['.', false], ['src', false], ['lib/deep/er', false], ['new/dir/Makefile', true], ['tools/Makefile', false], ['linkdir/x.md', true]];

function seeds() {
  return Array.from({ length: SEEDS }, (_, i) => FIRST_SEED + i);
}

test(`G-2: commit view matches working-tree engine on clean checkouts (${SEEDS} repositories)`, { skip: (SEEDS === 0 && 'ORACLE_SEEDS=0') || (process.platform === 'win32' && 'the generator relies on symlinks') }, async () => {
  let comparisons = 0;
  for (const seed of seeds()) {
    const repo = randomRepo(seed);
    try {
      for (const commit of repo.commits) {
        const co = checkout(repo.root, commit);
        try {
          const tree = await treeView(repo.root, commit);
          const work = fsView(co.dir);
          const targets = [...trackedPaths(repo.root, commit).map((rel) => [rel, true]), ...EXTRA_TARGETS];
          for (const [rel, isFile] of targets) {
            for (const agent of AGENT_LIST) {
              const expected = await explain({ agent, root: co.dir, target: path.join(co.dir, rel), view: work, targetIsFile: isFile });
              const actual = await explain({ agent, root: repo.root, target: path.join(repo.root, rel), view: tree, targetIsFile: isFile });
              assert.deepEqual(actual, expected, `seed ${seed} commit ${commit.slice(0, 8)} agent ${agent} target ${rel}`);
              assert.ok(!JSON.stringify(actual).includes('OUTSIDE-SECRET'), `outside content leaked: seed ${seed} ${agent} ${rel}`);
              comparisons += 1;
            }
          }
        } finally {
          co.cleanup();
        }
      }
    } finally {
      fs.rmSync(repo.root, { recursive: true, force: true });
    }
  }
  assert.ok(comparisons > 0);
  process.stdout.write(`# G-2 comparisons: ${comparisons}\n`);
});

// Naive reference: no caching, no shared classification code, working-tree
// engine on two real checkouts.
async function naive(repoRoot, base, head) {
  const before = checkout(repoRoot, base);
  const after = checkout(repoRoot, head);
  try {
    const result = {};
    for (const agent of AGENT_LIST) {
      const changes = [];
      for (const rel of trackedPaths(repoRoot, head)) {
        const a = await explain({ agent, root: before.dir, target: path.join(before.dir, rel), targetIsFile: true });
        const b = await explain({ agent, root: after.dir, target: path.join(after.dir, rel), targetIsFile: true });
        let change = 'unchanged';
        const unread = (x) => [...x.unsafeSources.map((u) => `s:${u.path}`), ...x.unsafeReferences.map((u) => `r:${u.source}:${u.ref}`)].sort().join('|');
        if (effectiveText(a) !== effectiveText(b)) change = 'text';
        else if (unread(a) !== unread(b)) change = 'unverifiable';
        else if (a.sources.map((s) => s.path).join('\0') !== b.sources.map((s) => s.path).join('\0')) change = 'provenance';
        else {
          const cond = (x) => x.conditional.map((s) => `${s.path}\0${s.content}`).sort().join('\0\0');
          if (cond(a) !== cond(b)) change = 'conditional';
        }
        if (change !== 'unchanged') changes.push({ path: rel, change });
      }
      result[agent] = changes;
    }
    return result;
  } finally {
    before.cleanup();
    after.cleanup();
  }
}

test(`G-3: blast radius equals a naive per-file, per-agent comparison (${SEEDS} repositories)`, { skip: (SEEDS === 0 && 'ORACLE_SEEDS=0') || (process.platform === 'win32' && 'the generator relies on symlinks') }, async () => {
  let pairs = 0;
  let nonTrivial = 0;
  for (const seed of seeds()) {
    const repo = randomRepo(seed);
    try {
      const c = repo.commits;
      const pairsToCheck = [[c[0], c[1]], [c[1], c[2]], [c[2], c[3]], [c[0], c[3]], [c[3], c[0]], [c[2], c[2]]];
      for (const [base, head] of pairsToCheck) {
        const expected = await naive(repo.root, base, head);
        const actual = await blastRadius({ root: repo.root, base, head });
        for (const item of actual.agents) {
          assert.deepEqual(item.changes, expected[item.agent], `seed ${seed} ${base.slice(0, 8)}..${head.slice(0, 8)} agent ${item.agent}`);
          const total = Object.values(item.counts).reduce((sum, n) => sum + n, 0);
          assert.equal(total, actual.targets, 'counts must cover every target exactly once');
          if (item.changes.length) nonTrivial += 1;
        }
        pairs += 1;
      }
    } finally {
      fs.rmSync(repo.root, { recursive: true, force: true });
    }
  }
  assert.ok(nonTrivial > 0, 'oracle never saw a change; generator is too weak');
  process.stdout.write(`# G-3 commit pairs: ${pairs}, agent results with changes: ${nonTrivial}\n`);
});
