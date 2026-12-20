import path from 'node:path';
import { AGENTS, CERTAINTY } from './constants.js';
import { directoriesBetween, isWithin, relative } from './paths.js';
import { parseFrontmatter, matchesAnyGlob } from './text.js';
import { resolveReferences } from './references.js';
import { OUTSIDE_REASON, fsView, inspect, targetDirectoryIn } from './view.js';

// Reads one instruction source through the shared guard.
// Returns { source } when readable, { present: true } when it exists but must
// not be read (recorded in unsafeSources), or {} when absent.
async function load(ctx, absolute, extra = {}) {
  const state = await inspect(ctx.view, absolute, 'file');
  if (state.status === 'outside') {
    ctx.unsafeSources.push({ path: relative(ctx.root, absolute), reason: OUTSIDE_REASON });
    return { present: true };
  }
  if (state.status !== 'ok') return {};
  const content = await ctx.view.readFile(absolute);
  return { present: true, source: { path: relative(ctx.root, absolute), content, ...extra } };
}

async function codex(ctx) {
  const sources = [];
  for (const dir of directoriesBetween(ctx.root, ctx.directory)) {
    for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
      const loaded = await load(ctx, path.join(dir, name), { role: name.includes('override') ? 'override' : 'instructions' });
      if (!loaded.present) continue;
      if (loaded.source && loaded.source.content.trim()) sources.push(loaded.source);
      break;
    }
  }
  return {
    agent: AGENTS.CODEX,
    certainty: CERTAINTY.EXACT,
    model: 'Repository instruction chain from project root to target directory; AGENTS.override.md wins within a directory.',
    sources,
    conditional: [],
    notes: ['Repository-only reconstruction; user-global ~/.codex guidance is intentionally outside scope.']
  };
}

async function chainWithImports(ctx, fileName) {
  const sources = [];
  const missingReferences = [];
  const unsafeReferences = [];
  for (const dir of directoriesBetween(ctx.root, ctx.directory)) {
    const candidate = path.join(dir, fileName);
    const loaded = await load(ctx, candidate, { role: 'instructions' });
    if (!loaded.source) continue;
    const source = loaded.source;
    sources.push(source);
    const refs = await resolveReferences({ root: ctx.root, sourceFile: candidate, text: source.content, allowHome: false, maxDepth: 5, view: ctx.view });
    for (const item of refs.imported) sources.push({ ...item, role: 'import', importedBy: source.path });
    missingReferences.push(...refs.missing);
    unsafeReferences.push(...refs.unsafe);
  }
  return { sources, missingReferences, unsafeReferences };
}

async function claude(ctx) {
  const chain = await chainWithImports(ctx, 'CLAUDE.md');
  return {
    agent: AGENTS.CLAUDE,
    certainty: CERTAINTY.PARTIAL,
    model: 'CLAUDE.md chain from repository root to target directory, plus repository-local @imports up to five hops.',
    ...chain,
    conditional: [],
    notes: [
      'Claude Code can discover nested CLAUDE.md files lazily when it reads those subtrees; this command reports the target path chain.',
      'User-level ~/.claude/CLAUDE.md and home imports are intentionally outside repository analysis.'
    ]
  };
}

async function gemini(ctx) {
  const chain = await chainWithImports(ctx, 'GEMINI.md');
  return {
    agent: AGENTS.GEMINI,
    certainty: CERTAINTY.PARTIAL,
    model: 'Repository root-to-target GEMINI.md chain with repository-local @imports.',
    ...chain,
    conditional: [],
    notes: [
      'Gemini CLI also scans context files below the session working directory and respects ignore rules; v0.1 does not claim to reproduce that broad descendant scan.',
      'Global ~/.gemini/GEMINI.md is intentionally outside repository analysis.'
    ]
  };
}

// Per-view caches: the rule files and their parsed frontmatter do not depend
// on the target, so a view computes them once.
function copilotRules(ctx) {
  return ctx.view.memo('copilot-rules', async () => {
    const unsafe = [];
    const rules = [];
    const instructionsDir = path.join(ctx.root, '.github', 'instructions');
    const state = await inspect(ctx.view, instructionsDir, 'directory');
    if (state.status === 'outside') unsafe.push({ path: relative(ctx.root, instructionsDir), reason: OUTSIDE_REASON });
    if (state.status === 'ok') {
      const files = (await ctx.view.walk(instructionsDir, { ignore: [] })).filter((file) => file.endsWith('.instructions.md'));
      for (const file of files.sort()) {
        const content = await ctx.view.readFile(file);
        const parsed = parseFrontmatter(content);
        rules.push({ path: relative(ctx.root, file), content, instructionContent: parsed.body, applyTo: parsed.data.applyTo ?? null });
      }
    }
    return { rules, unsafe };
  });
}

function cursorRules(ctx) {
  return ctx.view.memo('cursor-rules', async () => {
    const allFiles = await ctx.view.walk(ctx.root);
    const ruleFiles = allFiles.filter((file) => file.replaceAll('\\', '/').includes('/.cursor/rules/') && file.endsWith('.mdc'));
    const rules = [];
    for (const file of ruleFiles.sort()) {
      const content = await ctx.view.readFile(file);
      const parsed = parseFrontmatter(content);
      const cursorDir = path.dirname(path.dirname(file));
      rules.push({
        file,
        content,
        instructionContent: parsed.body,
        alwaysApply: String(parsed.data.alwaysApply ?? '').toLowerCase() === 'true',
        globs: parsed.data.globs ?? '',
        scopeRoot: path.dirname(cursorDir)
      });
    }
    return rules;
  });
}

async function copilot(ctx) {
  const sources = [];
  const conditional = [];
  const targetRel = relative(ctx.root, ctx.target);
  const repoWide = await load(ctx, path.join(ctx.root, '.github', 'copilot-instructions.md'), { role: 'repository-wide' });
  if (repoWide.source) sources.push(repoWide.source);

  const { rules, unsafe } = await copilotRules(ctx);
  ctx.unsafeSources.push(...unsafe);
  for (const rule of rules) {
    const entry = { path: rule.path, content: rule.content, instructionContent: rule.instructionContent, role: 'path-specific', applyTo: rule.applyTo };
    if (rule.applyTo && matchesAnyGlob(targetRel, rule.applyTo)) sources.push(entry);
    else conditional.push({ ...entry, reason: rule.applyTo ? 'applyTo does not match target' : 'missing applyTo frontmatter' });
  }

  return {
    agent: AGENTS.COPILOT,
    certainty: CERTAINTY.EXACT,
    model: 'Repository-wide .github/copilot-instructions.md plus matching .github/instructions/**/*.instructions.md applyTo globs.',
    sources,
    conditional,
    notes: [
      'This profile models repository-wide and path-specific Copilot custom instructions. Copilot feature support for AGENTS.md/CLAUDE.md/GEMINI.md varies by surface and is intentionally reported separately by those profiles.'
    ]
  };
}

async function cursor(ctx) {
  const sources = [];
  const conditional = [];
  const legacy = await load(ctx, path.join(ctx.root, '.cursorrules'), { role: 'legacy-always' });
  if (legacy.source) sources.push(legacy.source);

  for (const rule of await cursorRules(ctx)) {
    const inScope = isWithin(rule.scopeRoot, ctx.target);
    const scopedTarget = inScope ? relative(rule.scopeRoot, ctx.target) : null;
    const entry = {
      path: relative(ctx.root, rule.file),
      content: rule.content,
      instructionContent: rule.instructionContent,
      role: 'project-rule',
      globs: rule.globs || null,
      alwaysApply: rule.alwaysApply,
      scope: relative(ctx.root, rule.scopeRoot)
    };
    if (inScope && (rule.alwaysApply || (rule.globs && matchesAnyGlob(scopedTarget, rule.globs)))) sources.push(entry);
    else conditional.push({
      ...entry,
      reason: !inScope
        ? `rule is scoped to ${relative(ctx.root, rule.scopeRoot)}`
        : (rule.globs ? 'glob does not match target' : 'agent-requested/manual rule cannot be proven active statically')
    });
  }

  return {
    agent: AGENTS.CURSOR,
    certainty: CERTAINTY.CONDITIONAL,
    model: 'Always rules and target-matching auto-attached .cursor/rules/*.mdc rules; agent-requested/manual rules stay conditional.',
    sources,
    conditional,
    notes: ['.cursorrules is included as supported legacy project guidance but marked legacy.']
  };
}

const PROFILES = {
  [AGENTS.CODEX]: codex,
  [AGENTS.CLAUDE]: claude,
  [AGENTS.COPILOT]: copilot,
  [AGENTS.CURSOR]: cursor,
  [AGENTS.GEMINI]: gemini
};

// options.view: repository view (default: working tree)
// options.targetIsFile: skip the extension heuristic when the caller knows
export async function resolveProfile(agent, root, target, options = {}) {
  const profile = PROFILES[agent];
  if (!profile) throw new Error(`unsupported agent: ${agent}`);
  const view = options.view ?? fsView(root);
  const directory = await targetDirectoryIn(view, target, { isFile: options.targetIsFile });
  const ctx = { root, target, directory, view, unsafeSources: [] };
  const result = await profile(ctx);
  return { ...result, unsafeSources: ctx.unsafeSources };
}
