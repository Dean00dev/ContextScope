import fs from 'node:fs/promises';
import path from 'node:path';
import { isWithin, walk } from './paths.js';

// A repository view is the only way profiles touch repository contents.
// fsView reads the working tree; treeView (git.js) reads a commit.
//
// Contract, shared by every view (symlinks are followed by every call):
//   exists(abs)       -> boolean
//   isFile(abs)       -> boolean, regular file
//   isDirectory(abs)  -> boolean
//   realpath(abs)     -> absolute path; throws if abs does not exist
//   rootReal()        -> real path of the repository root
//   readFile(abs)     -> utf8 string; throws if not a readable file
//   walk(dir, opts)   -> regular files below dir, not following symlinked
//                        entries; names in opts.ignore are skipped at every level
//   memo(key, fn)     -> per-view cache

function makeMemo() {
  const cache = new Map();
  return (key, fn) => {
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(fn));
    return cache.get(key);
  };
}

export function fsView(root) {
  let rootReal;
  async function stat(abs) {
    try {
      return await fs.stat(abs);
    } catch {
      return null;
    }
  }
  return {
    kind: 'worktree',
    root,
    async exists(abs) {
      try {
        await fs.access(abs);
        return true;
      } catch {
        return false;
      }
    },
    async isFile(abs) {
      return Boolean((await stat(abs))?.isFile());
    },
    async isDirectory(abs) {
      return Boolean((await stat(abs))?.isDirectory());
    },
    realpath: (abs) => fs.realpath(abs),
    rootReal() {
      rootReal ??= fs.realpath(root);
      return rootReal;
    },
    readFile: (abs) => fs.readFile(abs, 'utf8'),
    walk: (dir, options) => walk(dir, options),
    memo: makeMemo()
  };
}

// Shared guard. Every profile read goes through here, so both views apply
// one rule: never read or list anything whose real path leaves the repository.
//   { status: 'ok' | 'missing' | 'outside' | 'not-file' | 'not-directory' }
export async function inspect(view, abs, kind = 'file') {
  if (!(await view.exists(abs))) return { status: 'missing' };
  let real;
  try {
    real = await view.realpath(abs);
  } catch {
    return { status: 'missing' };
  }
  if (!isWithin(await view.rootReal(), real)) return { status: 'outside' };
  if (kind === 'file' && !(await view.isFile(abs))) return { status: 'not-file' };
  if (kind === 'directory' && !(await view.isDirectory(abs))) return { status: 'not-directory' };
  return { status: 'ok' };
}

export const OUTSIDE_REASON = 'resolves outside repository';

export function targetDirectoryIn(view, target, { isFile = false } = {}) {
  if (isFile) return Promise.resolve(path.dirname(target));
  return (async () => {
    if (await view.isDirectory(target)) return target;
    if (await view.exists(target)) return path.dirname(target);
    return path.extname(target) ? path.dirname(target) : target;
  })();
}
