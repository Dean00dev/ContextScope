// Seeded random repositories for the differential oracles (G-2, G-3).
// Deliberately hostile: dangling and looping symlinks, symlinked directories,
// directory @references, empty overrides, nested Cursor scopes, tracked
// node_modules, extensionless files and import cycles.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (list) => list[Math.floor(next() * list.length)],
    chance: (p) => next() < p
  };
}

export function sh(cwd, args, input) {
  return execFileSync('git', args, {
    cwd,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' }
  }).toString();
}

const DIRS = ['', 'src', 'src/auth', 'src/ui', 'docs', 'lib', 'lib/deep/er', 'frontend', 'frontend/app', 'node_modules/pkg', 'tools'];
const LINES = ['- run tests', '- use tabs', '- use spaces', '- never log tokens', '# Heading', '---', '', '   ', '- prefer small PRs', '- document public APIs'];
const GLOBS = ['**/*.ts', 'src/**', 'src/auth/**', '*.md', '**/Makefile', 'lib/**/*.js', 'frontend/**', 'nomatch/**', '**/*.ts, **/*.js'];

function body(r) {
  const lines = [];
  for (let i = 0, n = r.int(4); i < n; i += 1) lines.push(r.pick(LINES));
  return lines.join(r.chance(0.2) ? '\r\n' : '\n');
}

function withRefs(r, dir, text) {
  const refs = ['docs/style.md', 'docs', 'missing.md', '../escape.md', 'style-link.md', 'docs/loop.md', 'CLAUDE.md', 'src/notes.md', 'node_modules/pkg/readme.md', '~/home.md', 'vendor/sub'];
  let out = text;
  for (let i = 0, n = r.int(3); i < n; i += 1) {
    const ref = r.pick(refs);
    const rel = dir && !ref.startsWith('~') ? path.posix.relative(dir, ref) || '.' : ref;
    out += `\nSee @${r.chance(0.5) ? rel : ref}${r.pick(['', '.', ',', ''])}`;
  }
  return out;
}

function frontmatter(entries, text) {
  const lines = Object.entries(entries).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: "${v}"`);
  return lines.length ? `---\n${lines.join('\n')}\n---\n${text}` : text;
}

// One mutation step over the working tree. Returns nothing; caller commits.
function mutate(r, root) {
  const write = (rel, content) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (fs.existsSync(full) && fs.lstatSync(full).isDirectory()) return;
    try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(full, content);
  };
  const link = (rel, target) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
    fs.symlinkSync(target, full);
  };
  const dir = r.pick(DIRS);
  const at = (name) => (dir ? `${dir}/${name}` : name);
  const choice = r.int(17);
  switch (choice) {
    case 0: write(at('AGENTS.md'), body(r)); break;
    case 1: write(at('AGENTS.override.md'), r.chance(0.3) ? '  \n' : body(r)); break;
    case 2: write(at('CLAUDE.md'), withRefs(r, dir, body(r))); break;
    case 3: write(at('GEMINI.md'), withRefs(r, dir, body(r))); break;
    case 4: write('.github/copilot-instructions.md', body(r)); break;
    case 5: write(`.github/instructions/${r.pick(['sec', 'ts', 'docs', 'nested/x'])}.instructions.md`, frontmatter({ applyTo: r.chance(0.8) ? r.pick(GLOBS) : undefined }, body(r))); break;
    case 6: write(`${r.pick(['', 'frontend/', 'lib/', 'node_modules/pkg/'])}.cursor/rules/${r.pick(['a', 'b', 'c'])}.mdc`, frontmatter({ alwaysApply: r.pick(['true', 'false', undefined]), globs: r.chance(0.6) ? r.pick(GLOBS) : undefined }, body(r))); break;
    case 7: write('.cursorrules', body(r)); break;
    case 8: write(r.pick(['docs/style.md', 'src/notes.md', 'node_modules/pkg/readme.md']), withRefs(r, 'docs', body(r))); break;
    case 9: write('docs/loop.md', 'Back to @CLAUDE.md and @docs/loop.md'); break;
    case 10: write(at(r.pick(['index.ts', 'main.js', 'Makefile', 'README.md', 'x.py'])), `${r.int(1000)}`); break;
    case 16: link(r.pick(['.cursor/rules/linked.mdc', '.github/instructions/linked.instructions.md', 'frontend/.cursor/rules/l.mdc']), r.pick(['../../docs/style.md', '../../../docs/style.md', '../../AGENTS.md', 'nowhere.mdc'])); break;
    case 11: link(at(r.pick(['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'style-link.md'])), r.pick(['docs/style.md', '../docs/style.md', 'docs', 'nowhere.md', 'self-loop'])); break;
    case 12: link(r.pick(['self-loop', 'loop-a']), r.pick(['self-loop', 'loop-b', 'loop-a'])); break;
    case 13: link(r.pick(['linkdir', 'src/linked']), r.pick(['docs', '../docs', 'src', 'nothing'])); break;
    case 14: {
      const files = sh(root, ['ls-files']).split('\n').filter(Boolean);
      if (files.length) fs.rmSync(path.join(root, r.pick(files)), { force: true, recursive: true });
      break;
    }
    case 15: {
      const files = sh(root, ['ls-files']).split('\n').filter(Boolean);
      if (!files.length) break;
      const from = r.pick(files);
      const to = at(path.posix.basename(r.pick([from, 'AGENTS.md', 'CLAUDE.md', 'moved.md'])));
      if (from === to) break;
      try {
        const stat = fs.lstatSync(path.join(root, from));
        if (stat.isSymbolicLink()) break;
        const content = fs.readFileSync(path.join(root, from));
        fs.rmSync(path.join(root, from));
        write(to, content);
      } catch { /* ignore */ }
      break;
    }
    default: break;
  }
}

// Builds a repository with `commits` commits. Returns { root, commits: [oid...] }.
export function randomRepo(seed, { commits = 4, stepsPerCommit = 6 } = {}) {
  const r = rng(seed);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `contextscope-rand-${seed}-`));
  sh(root, ['init', '-q', '-b', 'main']);
  sh(root, ['config', 'core.symlinks', 'true']);
  const oids = [];
  for (let c = 0; c < commits; c += 1) {
    for (let s = 0; s < (c === 0 ? stepsPerCommit * 3 : stepsPerCommit); s += 1) mutate(r, root);
    sh(root, ['add', '-A']);
    if (c === 0 && r.chance(0.5)) {
      // A gitlink entry without a real submodule: a clean checkout shows an empty directory.
      sh(root, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/sub`]);
    }
    sh(root, ['commit', '-q', '--allow-empty', '-m', `c${c}`]);
    oids.push(sh(root, ['rev-parse', 'HEAD']).trim());
  }
  return { root, commits: oids };
}

// Clean checkout of one commit into a fresh directory, without hooks or filters.
// The checkout sits inside a parent that also holds the files the generator's
// escaping symlinks point at, so "outside and present" is what both views see
// (the declared tree-view rule; see docs/BLAST_RADIUS.md).
export function checkout(repoRoot, commit) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'contextscope-co-'));
  fs.mkdirSync(path.join(parent, 'docs'));
  fs.writeFileSync(path.join(parent, 'docs', 'style.md'), 'OUTSIDE-SECRET');
  const dir = path.join(parent, 'repo');
  fs.mkdirSync(dir);
  const entries = sh(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0').filter(Boolean);
  for (const record of entries) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    const rel = record.slice(tab + 1);
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (mode === '160000') fs.mkdirSync(full, { recursive: true });
    else if (mode === '120000') fs.symlinkSync(execFileSync('git', ['cat-file', 'blob', oid], { cwd: repoRoot }).toString(), full);
    else fs.writeFileSync(full, execFileSync('git', ['cat-file', 'blob', oid], { cwd: repoRoot }));
  }
  return { dir, cleanup: () => fs.rmSync(parent, { recursive: true, force: true }) };
}

export function trackedPaths(repoRoot, commit) {
  return sh(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0').filter(Boolean)
    .filter((record) => !record.startsWith('160000'))
    .map((record) => record.slice(record.indexOf('\t') + 1))
    .sort();
}
