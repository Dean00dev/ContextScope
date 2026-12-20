import path from 'node:path';
import { AGENT_LIST, AGENTS } from './constants.js';
import { classifyInstructionFile, effectiveText } from './analyze.js';
import { resolveProfile } from './profiles.js';
import { changedPaths, mergeBase, resolveCommit, treeView } from './git.js';

export const CHANGE = Object.freeze({
  TEXT: 'text',
  UNVERIFIABLE: 'unverifiable',
  PROVENANCE: 'provenance',
  CONDITIONAL: 'conditional',
  UNCHANGED: 'unchanged'
});

// Profiles whose result depends only on the target's directory. For these a
// single resolution per directory is reused; for path-glob profiles it is not.
const DIRECTORY_SCOPED = new Set([AGENTS.CODEX, AGENTS.CLAUDE, AGENTS.GEMINI]);

function fingerprint(profile) {
  return {
    text: effectiveText(profile),
    // Sources the engine refused to read (outside the repository). The agent
    // itself may read them, so a change here is reported, not hidden.
    unverifiable: JSON.stringify([
      ...(profile.unsafeSources ?? []).map((item) => `source\0${item.path}`),
      ...(profile.unsafeReferences ?? []).map((item) => `reference\0${item.source}\0${item.ref}`)
    ].sort()),
    provenance: JSON.stringify(profile.sources.map((source) => source.path)),
    conditional: JSON.stringify(profile.conditional.map((source) => [source.path, source.content]).sort())
  };
}

export function classifyChange(before, after) {
  if (before.text !== after.text) return CHANGE.TEXT;
  if (before.unverifiable !== after.unverifiable) return CHANGE.UNVERIFIABLE;
  if (before.provenance !== after.provenance) return CHANGE.PROVENANCE;
  if (before.conditional !== after.conditional) return CHANGE.CONDITIONAL;
  return CHANGE.UNCHANGED;
}

function resolver(view, root) {
  const cache = new Map();
  return (agent, rel) => {
    const target = path.join(root, ...rel.split('/'));
    const key = DIRECTORY_SCOPED.has(agent) ? `${agent}\0dir\0${path.posix.dirname(rel)}` : `${agent}\0path\0${rel}`;
    if (!cache.has(key)) {
      cache.set(key, resolveProfile(agent, root, target, { view, targetIsFile: true }).then(fingerprint));
    }
    return cache.get(key);
  };
}

export async function blastRadius({ root, base, head = 'HEAD', useMergeBase = false }) {
  if (!base) throw new Error('blast-radius requires --base');
  const headCommit = await resolveCommit(root, head);
  let baseCommit = await resolveCommit(root, base);
  if (useMergeBase) baseCommit = await mergeBase(root, baseCommit, headCommit);

  const [baseView, headView, changes] = await Promise.all([
    treeView(root, baseCommit),
    treeView(root, headCommit),
    changedPaths(root, baseCommit, headCommit)
  ]);

  const targets = headView.trackedPaths();
  const headSet = new Set(targets);
  const removedTargets = baseView.trackedPaths().filter((rel) => !headSet.has(rel)).length;

  const instructionFiles = changes
    .filter((change) => classifyInstructionFile(change.path) || (change.from && classifyInstructionFile(change.from)))
    .map((change) => (change.from ? { status: change.status, from: change.from, path: change.path } : { status: change.status, path: change.path }));

  const before = resolver(baseView, root);
  const after = resolver(headView, root);
  const agents = [];
  for (const agent of AGENT_LIST) {
    const counts = { [CHANGE.TEXT]: 0, [CHANGE.UNVERIFIABLE]: 0, [CHANGE.PROVENANCE]: 0, [CHANGE.CONDITIONAL]: 0, [CHANGE.UNCHANGED]: 0 };
    const changed = [];
    for (const rel of targets) {
      const change = classifyChange(await before(agent, rel), await after(agent, rel));
      counts[change] += 1;
      if (change !== CHANGE.UNCHANGED) changed.push({ path: rel, change });
    }
    const certainty = (await resolveProfile(agent, root, root, { view: headView })).certainty;
    agents.push({
      agent,
      certainty,
      affected: counts[CHANGE.TEXT] + counts[CHANGE.UNVERIFIABLE] + counts[CHANGE.PROVENANCE] > 0,
      counts,
      changes: changed
    });
  }

  return {
    schemaVersion: 1,
    kind: 'blast-radius',
    base: { rev: base, commit: baseCommit, mergeBase: useMergeBase },
    head: { rev: head, commit: headCommit },
    targets: targets.length,
    removedTargets,
    instructionFiles,
    agents
  };
}
