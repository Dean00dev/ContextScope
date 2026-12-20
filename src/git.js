import { execFile } from 'node:child_process';
import path from 'node:path';

const MAX_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_LISTING_BYTES = 512 * 1024 * 1024;
const MAX_LINK_HOPS = 40;

const REGULAR_MODES = new Set(['100644', '100755']);
const SYMLINK_MODE = '120000';
const SUBMODULE_MODE = '160000';

// Every git call: argument array, no shell, no prompts, no optional locks.
export function git(cwd, args, { encoding = 'utf8', maxBuffer = MAX_LISTING_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      encoding,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).trim().split('\n')[0];
        const wrapped = new Error(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ? `git output exceeded ${maxBuffer} bytes`
          : `git ${args[0]} failed: ${detail}`);
        wrapped.code = 'GIT_FAILED';
        reject(wrapped);
      } else resolve(stdout);
    });
  });
}

export async function resolveCommit(root, rev) {
  if (typeof rev !== 'string' || rev.length === 0) throw new Error('revision must be a non-empty string');
  if (rev.includes('\0')) throw new Error('revision contains a NUL byte');
  try {
    return (await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])).trim();
  } catch {
    throw new Error(`revision does not resolve to a commit: ${rev} (in a shallow CI clone, fetch with fetch-depth: 0)`);
  }
}

export async function mergeBase(root, a, b) {
  try {
    return (await git(root, ['merge-base', '--end-of-options', a, b])).trim();
  } catch {
    throw new Error('the two revisions have no merge base');
  }
}

export function parseLsTree(output) {
  const entries = new Map();
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode, type, oid });
  }
  return entries;
}

export function parseNameStatus(output) {
  const fields = output.split('\0');
  const changes = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i];
    if (!status) {
      i += 1;
      continue;
    }
    const letter = status[0];
    if (letter === 'R' || letter === 'C') {
      changes.push({ status: letter, from: fields[i + 1], path: fields[i + 2] });
      i += 3;
    } else {
      changes.push({ status: letter, path: fields[i + 1] });
      i += 2;
    }
  }
  return changes;
}

export async function changedPaths(root, base, head) {
  if (base === head) return [];
  const output = await git(root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', base, head, '--']);
  return parseNameStatus(output);
}

// Read-only view of one commit. Paths are absolute under `root` so that the
// profiles' path arithmetic is identical to the working-tree view.
export async function treeView(root, commit, { readBlob } = {}) {
  const entries = parseLsTree(await git(root, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  const dirs = new Set(['']);
  for (const [rel, entry] of entries) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
    // A clean checkout leaves an uninitialised submodule as an empty directory.
    if (entry.mode === SUBMODULE_MODE) dirs.add(rel);
  }

  const blobCache = new Map();
  const read = readBlob ?? (async (oid) => git(root, ['cat-file', 'blob', oid], { encoding: 'buffer', maxBuffer: MAX_BLOB_BYTES }));
  function blob(oid) {
    if (!blobCache.has(oid)) {
      blobCache.set(oid, read(oid).catch((error) => {
        if (/exceeded/u.test(error.message)) throw new Error(`blob ${oid} is larger than ${MAX_BLOB_BYTES} bytes`);
        throw error;
      }));
    }
    return blobCache.get(oid);
  }

  function toRel(abs) {
    const rel = path.relative(root, abs);
    if (rel === '') return { rel: '' };
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { outside: true };
    return { rel: rel.split(path.sep).join('/') };
  }

  // Physical resolution, one component at a time, like realpath(3).
  // Result: { kind: 'inside', rel } | { kind: 'outside', abs } | { kind: 'missing' }
  const resolveCache = new Map();
  async function resolve(abs) {
    if (resolveCache.has(abs)) return resolveCache.get(abs);
    const result = await resolveUncached(abs);
    resolveCache.set(abs, result);
    return result;
  }

  // When resolution leaves the repository:
  //   - if the probed path itself (or a link it ends on) points outside, the
  //     entry exists in the commit: report it as outside (present, unsafe);
  //   - if components of the probed path remain below an outside directory,
  //     nothing is known about them: report missing.
  async function resolveUncached(abs) {
    const start = toRel(abs);
    if (start.outside) return { kind: 'outside', abs };
    const pending = (start.rel ? start.rel.split('/') : []).map((name) => ({ name, probed: true }));
    const leave = (outsideAbs) => (pending.some((part) => part.probed && part.name !== '' && part.name !== '.')
      ? { kind: 'missing' }
      : { kind: 'outside', abs: outsideAbs });
    const resolved = [];
    let hops = 0;
    while (pending.length) {
      const { name } = pending.shift();
      if (name === '' || name === '.') continue;
      if (name === '..') {
        if (resolved.length === 0) return leave(path.resolve(root, '..', ...pending.map((part) => part.name)));
        resolved.pop();
        continue;
      }
      resolved.push(name);
      const current = resolved.join('/');
      const entry = entries.get(current);
      if (entry?.mode === SYMLINK_MODE) {
        hops += 1;
        if (hops > MAX_LINK_HOPS) return { kind: 'missing' };
        const target = (await blob(entry.oid)).toString('utf8');
        resolved.pop();
        const fromTarget = (rel) => rel.split('/').map((part) => ({ name: part, probed: false }));
        if (path.posix.isAbsolute(target) || path.win32.isAbsolute(target)) {
          const inside = toRel(path.resolve(target));
          if (inside.outside) return leave(path.resolve(target, ...pending.map((part) => part.name)));
          resolved.length = 0;
          pending.unshift(...(inside.rel ? fromTarget(inside.rel) : []));
        } else {
          pending.unshift(...fromTarget(target));
        }
        continue;
      }
      if (entry && entry.mode !== SUBMODULE_MODE) {
        if (pending.some((part) => part.name !== '' && part.name !== '.')) return { kind: 'missing' };
        continue;
      }
      if (!dirs.has(current)) return { kind: 'missing' };
    }
    return { kind: 'inside', rel: resolved.join('/') };
  }

  const absOf = (rel) => (rel ? path.join(root, ...rel.split('/')) : root);
  const fileEntry = (rel) => {
    const entry = entries.get(rel);
    return entry && REGULAR_MODES.has(entry.mode) ? entry : null;
  };
  const memoCache = new Map();

  return {
    kind: 'commit',
    root,
    commit,
    // Tracked paths at this commit, excluding submodules.
    trackedPaths() {
      return [...entries].filter(([, entry]) => entry.mode !== SUBMODULE_MODE).map(([rel]) => rel).sort();
    },
    async exists(abs) {
      const r = await resolve(abs);
      if (r.kind === 'missing') return false;
      if (r.kind === 'outside') return true;
      return r.rel === '' || dirs.has(r.rel) || Boolean(fileEntry(r.rel));
    },
    async isFile(abs) {
      const r = await resolve(abs);
      return r.kind === 'inside' && Boolean(fileEntry(r.rel));
    },
    async isDirectory(abs) {
      const r = await resolve(abs);
      return r.kind === 'inside' && dirs.has(r.rel);
    },
    async realpath(abs) {
      const r = await resolve(abs);
      if (r.kind === 'missing') {
        const error = new Error(`ENOENT: ${abs}`);
        error.code = 'ENOENT';
        throw error;
      }
      return r.kind === 'outside' ? r.abs : absOf(r.rel);
    },
    rootReal: async () => root,
    async readFile(abs) {
      const r = await resolve(abs);
      const entry = r.kind === 'inside' ? fileEntry(r.rel) : null;
      if (!entry) {
        const error = new Error(`not a readable file in ${commit.slice(0, 12)}: ${abs}`);
        error.code = r.kind === 'inside' && dirs.has(r.rel) ? 'EISDIR' : 'ENOENT';
        throw error;
      }
      return (await blob(entry.oid)).toString('utf8');
    },
    async walk(dir, options = {}) {
      const ignored = new Set(options.ignore ?? ['.git', 'node_modules']);
      const r = await resolve(dir);
      if (r.kind !== 'inside' || !dirs.has(r.rel)) return [];
      const prefix = r.rel ? `${r.rel}/` : '';
      const files = [];
      for (const [rel, entry] of entries) {
        if (!REGULAR_MODES.has(entry.mode) || !rel.startsWith(prefix)) continue;
        const below = rel.slice(prefix.length).split('/');
        if (below.some((name) => ignored.has(name))) continue;
        files.push(path.join(dir, ...below));
      }
      return files;
    },
    memo(key, fn) {
      if (!memoCache.has(key)) memoCache.set(key, Promise.resolve().then(fn));
      return memoCache.get(key);
    }
  };
}
