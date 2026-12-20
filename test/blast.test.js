// Gate G-4: one named test per case in docs/BLAST_RADIUS.md.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { blastRadius } from '../src/blast.js';
import { explain } from '../src/analyze.js';
import { treeView } from '../src/git.js';
import { headline, renderBlastMarkdown, renderBlastText } from '../src/blast-render.js';
import { sh } from './support/random-repo.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// A repository driven by a list of commits; each commit is a map of
// path -> content (string), null (delete) or { link: target }.
function history(t, commits) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contextscope-blast-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  sh(root, ['init', '-q', '-b', 'main']);
  const oids = [];
  for (const files of commits) {
    for (const [rel, value] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.rmSync(full, { recursive: true, force: true });
      if (value === null) continue;
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (typeof value === 'object') fs.symlinkSync(value.link, full);
      else fs.writeFileSync(full, value);
    }
    sh(root, ['add', '-A']);
    sh(root, ['commit', '-q', '--allow-empty', '-m', `c${oids.length}`]);
    oids.push(sh(root, ['rev-parse', 'HEAD']).trim());
  }
  return { root, oids };
}

function agentOf(result, agent) {
  return result.agents.find((item) => item.agent === agent);
}

function changesOf(result, agent) {
  return Object.fromEntries(agentOf(result, agent).changes.map((change) => [change.path, change.change]));
}

function run(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
  });
}

const BASE_FILES = {
  'src/auth/login.ts': 'a',
  'src/auth/token.ts': 'b',
  'src/ui/button.ts': 'c',
  'docs/guide.md': 'd'
};

test('Copilot path-specific edit affects only matching files and produces the roadmap sentence', async (t) => {
  const rule = (extra) => `---\napplyTo: "src/auth/**"\n---\n- Never log tokens\n${extra}`;
  const repo = history(t, [
    { ...BASE_FILES, '.github/instructions/security.instructions.md': rule('') },
    { '.github/instructions/security.instructions.md': rule('- Rotate keys\n') }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(changesOf(result, 'copilot'), {
    '.github/instructions/security.instructions.md': 'conditional',
    'docs/guide.md': 'conditional',
    'src/auth/login.ts': 'text',
    'src/auth/token.ts': 'text',
    'src/ui/button.ts': 'conditional'
  });
  assert.equal(agentOf(result, 'copilot').affected, true);
  for (const agent of ['codex', 'claude', 'cursor', 'gemini']) assert.equal(agentOf(result, agent).affected, false, agent);
  assert.equal(
    headline(result),
    '`.github/instructions/security.instructions.md` changed. Codex unaffected. Claude unaffected. Effective Copilot instructions changed for 2 tracked files. Cursor unaffected. Gemini unaffected.'
  );
});

test('adding a nested AGENTS.md affects only files below it', async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'AGENTS.md': 'root' }, { 'src/auth/AGENTS.md': 'auth rules' }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(changesOf(result, 'codex'), {
    'src/auth/AGENTS.md': 'text',
    'src/auth/login.ts': 'text',
    'src/auth/token.ts': 'text'
  });
  assert.deepEqual(result.instructionFiles, [{ status: 'A', path: 'src/auth/AGENTS.md' }]);
});

test('deleting an instruction file is a text change and is named in the headline', async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'GEMINI.md': 'gemini rules' }, { 'GEMINI.md': null }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.equal(agentOf(result, 'gemini').counts.text, 4);
  assert.match(headline(result), /^`GEMINI\.md` deleted\./u);
});

test('renaming AGENTS.md to AGENTS.override.md with identical text is provenance-only', async (t) => {
  const repo = history(t, [
    { ...BASE_FILES, 'AGENTS.md': '- same words' },
    { 'AGENTS.md': null, 'AGENTS.override.md': '- same words' }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  const codex = agentOf(result, 'codex');
  assert.equal(codex.counts.text, 0);
  // Four base files plus AGENTS.override.md itself, which is a target at head.
  assert.equal(codex.counts.provenance, 5);
  assert.equal(codex.affected, true);
  assert.deepEqual(result.instructionFiles, [{ status: 'R', from: 'AGENTS.md', path: 'AGENTS.override.md' }]);
  assert.match(headline(result), /Codex sources moved without text change for 5 tracked files\./u);
  // Rename detection must not depend on the user's diff.renames setting.
  sh(repo.root, ['config', 'diff.renames', 'false']);
  const again = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(again.instructionFiles, [{ status: 'R', from: 'AGENTS.md', path: 'AGENTS.override.md' }]);
});

test('an instruction file renamed to a non-instruction name is still listed', async (t) => {
  const repo = history(t, [
    { ...BASE_FILES, 'CLAUDE.md': '- keep this long line so rename detection pairs the files\n- and this one' },
    { 'CLAUDE.md': null, 'notes/old-claude.md': '- keep this long line so rename detection pairs the files\n- and this one' }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(result.instructionFiles, [{ status: 'R', from: 'CLAUDE.md', path: 'notes/old-claude.md' }]);
});

test('moving the root AGENTS.md into src is provenance below src and text loss elsewhere', async (t) => {
  const repo = history(t, [
    { ...BASE_FILES, 'AGENTS.md': '- run tests' },
    { 'AGENTS.md': null, 'src/AGENTS.md': '- run tests' }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(changesOf(result, 'codex'), {
    'docs/guide.md': 'text',
    'src/AGENTS.md': 'provenance',
    'src/auth/login.ts': 'provenance',
    'src/auth/token.ts': 'provenance',
    'src/ui/button.ts': 'provenance'
  });
});

test('an @import edit changes Claude even when no instruction-surface file changed', async (t) => {
  const repo = history(t, [
    { ...BASE_FILES, 'CLAUDE.md': 'Follow @docs/style.md', 'docs/style.md': '- two spaces' },
    { 'docs/style.md': '- tabs' }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(result.instructionFiles, []);
  assert.equal(agentOf(result, 'claude').counts.text, result.targets);
  assert.equal(agentOf(result, 'codex').affected, false);
  assert.match(headline(result), /^No instruction-surface files changed\. Codex unaffected\. Effective Claude instructions changed for 6 tracked files\./u);
});

test('editing an agent-requested Cursor rule is conditional-only and does not mark Cursor affected', async (t) => {
  const rule = (text) => `---\ndescription: "db"\nalwaysApply: false\n---\n${text}`;
  const repo = history(t, [{ ...BASE_FILES, '.cursor/rules/db.mdc': rule('old') }, { '.cursor/rules/db.mdc': rule('new') }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  const cursor = agentOf(result, 'cursor');
  assert.equal(cursor.counts.conditional, result.targets);
  assert.equal(cursor.affected, false);
  assert.match(headline(result), /Cursor unaffected\./u);
});

test('widening an applyTo glob makes newly matched files text changes', async (t) => {
  const rule = (glob) => `---\napplyTo: "${glob}"\n---\n- typed`;
  const repo = history(t, [
    { ...BASE_FILES, '.github/instructions/ts.instructions.md': rule('src/auth/**') },
    { '.github/instructions/ts.instructions.md': rule('**/*.ts') }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  const copilot = changesOf(result, 'copilot');
  assert.equal(copilot['src/ui/button.ts'], 'text');
  // Already matched before and the body is unchanged: same applied text.
  assert.equal(copilot['src/auth/login.ts'], undefined);
});

test('glob rules are resolved per file, not per directory', async (t) => {
  const copilotRule = (text) => `---\napplyTo: "**/*.ts"\n---\n${text}`;
  const cursorRule = (text) => `---\nglobs: "**/*.js"\nalwaysApply: false\n---\n${text}`;
  const repo = history(t, [
    { 'pkg/a.ts': '', 'pkg/b.js': '', '.github/instructions/ts.instructions.md': copilotRule('v1'), '.cursor/rules/js.mdc': cursorRule('v1') },
    { '.github/instructions/ts.instructions.md': copilotRule('v2'), '.cursor/rules/js.mdc': cursorRule('v2') }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.equal(changesOf(result, 'copilot')['pkg/a.ts'], 'text');
  assert.equal(changesOf(result, 'copilot')['pkg/b.js'], 'conditional');
  assert.equal(changesOf(result, 'cursor')['pkg/b.js'], 'text');
  assert.equal(changesOf(result, 'cursor')['pkg/a.ts'], 'conditional');
});

test('a new override shadows AGENTS.md in its directory, and an empty override still shadows', async (t) => {
  const repo = history(t, [
    { ...BASE_FILES, 'src/AGENTS.md': 'src rules' },
    { 'src/AGENTS.override.md': 'override rules' },
    { 'src/AGENTS.override.md': '   \n' }
  ]);
  const first = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.deepEqual(Object.keys(changesOf(first, 'codex')).sort(), ['src/AGENTS.md', 'src/AGENTS.override.md', 'src/auth/login.ts', 'src/auth/token.ts', 'src/ui/button.ts']);
  const second = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[2] });
  assert.equal(changesOf(second, 'codex')['src/auth/login.ts'], 'text', 'empty override drops src/AGENTS.md, matching explain');
});

test('a new @reference that leaves the repository is unverifiable, not unaffected', { skip: process.platform === 'win32' }, async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'CLAUDE.md': 'rules' }, { 'CLAUDE.md': 'rules\nAlso @~/.secrets/prompt.md' }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  const claude = agentOf(result, 'claude');
  assert.equal(claude.counts.text, result.targets, 'the CLAUDE.md text itself changed');
  const same = history(t, [{ ...BASE_FILES, 'CLAUDE.md': 'rules @~/a.md' }, { 'CLAUDE.md': 'rules @~/b.md' }]);
  const swapped = await blastRadius({ root: same.root, base: same.oids[0], head: same.oids[1] });
  assert.equal(agentOf(swapped, 'claude').counts.text, swapped.targets);
  const moved = history(t, [{ ...BASE_FILES, 'CLAUDE.md': 'Read @docs/x.md', 'docs/x.md': { link: '../../outside-a.md' } }, { 'docs/x.md': { link: '../../outside-b.md' } }]);
  const relinked = await blastRadius({ root: moved.root, base: moved.oids[0], head: moved.oids[1] });
  assert.equal(agentOf(relinked, 'claude').counts.text, 0);
  assert.equal(agentOf(relinked, 'claude').counts.unverifiable, 0, 'same reference, same outcome: unsafe both times');
});

test('a reference retargeted from a missing file to an outside link is unverifiable', { skip: process.platform === 'win32' }, async (t) => {
  const repo = history(t, [
    { ...BASE_FILES, 'CLAUDE.md': 'Read @docs/x.md', 'docs/x.md': { link: 'nowhere.md' } },
    { 'docs/x.md': { link: '../../outside.md' } }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  const claude = agentOf(result, 'claude');
  assert.equal(claude.counts.text, 0, 'nothing readable changed');
  assert.equal(claude.counts.unverifiable, result.targets);
});

test('an outside-pointing AGENTS.override.md still shadows AGENTS.md in its directory', { skip: process.platform === 'win32' }, async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'src/AGENTS.md': 'visible rules', 'src/AGENTS.override.md': { link: '../../elsewhere.md' } }]);
  // The outside file must exist: when it does not, the working tree treats the
  // link as absent (the declared divergence in docs/BLAST_RADIUS.md).
  const outsideFile = path.join(repo.root, '..', 'elsewhere.md');
  fs.writeFileSync(outsideFile, 'OUTSIDE');
  t.after(() => fs.rmSync(outsideFile, { force: true }));
  for (const view of [undefined, await treeView(repo.root, repo.oids[0])]) {
    const result = await explain({ agent: 'codex', root: repo.root, target: path.join(repo.root, 'src/auth/login.ts'), view, targetIsFile: true });
    assert.deepEqual(result.sources, [], 'the agent would read the override, not AGENTS.md');
    assert.deepEqual(result.unsafeSources, [{ path: 'src/AGENTS.override.md', reason: 'resolves outside repository' }]);
  }
});

test('commit view: submodules are empty directories and symlinked rule files are not listed', { skip: process.platform === 'win32' }, async (t) => {
  const repo = history(t, [{
    '.cursor/rules/real.mdc': '---\nalwaysApply: true\n---\nreal',
    '.cursor/rules/linked.mdc': { link: 'real.mdc' },
    'src/a.ts': 'x'
  }]);
  sh(repo.root, ['update-index', '--add', '--cacheinfo', `160000,${'3'.repeat(40)},vendor/lib`]);
  sh(repo.root, ['commit', '-q', '-m', 'gitlink']);
  const tree = await treeView(repo.root, sh(repo.root, ['rev-parse', 'HEAD']).trim());
  const sub = path.join(repo.root, 'vendor/lib');
  assert.equal(await tree.exists(sub), true);
  assert.equal(await tree.isDirectory(sub), true);
  assert.equal(await tree.isFile(sub), false);
  assert.deepEqual(await tree.walk(sub), []);
  const rules = (await tree.walk(repo.root)).map((file) => path.relative(repo.root, file).split(path.sep).join('/')).sort();
  assert.deepEqual(rules, ['.cursor/rules/real.mdc', 'src/a.ts']);
  const cursor = await explain({ agent: 'cursor', root: repo.root, target: path.join(repo.root, 'src/a.ts'), view: tree, targetIsFile: true });
  assert.deepEqual(cursor.sources.map((source) => source.path), ['.cursor/rules/real.mdc']);
});

test('commit view: an outside link is present, a path below an outside directory is absent', { skip: process.platform === 'win32' }, async (t) => {
  const repo = history(t, [{ 'linkdir': { link: '../somewhere' }, 'leak.md': { link: '../somewhere/file.md' }, 'chain.md': { link: 'leak.md' }, 'a.ts': '' }]);
  const tree = await treeView(repo.root, repo.oids[0]);
  const at = (rel) => path.join(repo.root, rel);
  assert.equal(await tree.exists(at('leak.md')), true, 'tracked link pointing outside is present');
  assert.equal(await tree.exists(at('chain.md')), true, 'link to such a link is present too');
  assert.equal(await tree.exists(at('linkdir')), true);
  assert.equal(await tree.exists(at('linkdir/AGENTS.md')), false, 'nothing is known below an outside directory');
  assert.equal(await tree.isFile(at('leak.md')), false);
  const codex = await explain({ agent: 'codex', root: repo.root, target: at('linkdir/x.ts'), view: tree, targetIsFile: true });
  assert.deepEqual(codex.unsafeSources, []);
});

test('Cursor rules under node_modules are ignored in both views', async (t) => {
  const repo = history(t, [{ 'node_modules/pkg/.cursor/rules/vendor.mdc': '---\nalwaysApply: true\n---\nvendor rule', 'node_modules/pkg/index.js': '', 'src/a.js': '' }]);
  for (const view of [undefined, await treeView(repo.root, repo.oids[0])]) {
    const result = await explain({ agent: 'cursor', root: repo.root, target: path.join(repo.root, 'node_modules/pkg/index.js'), view, targetIsFile: true });
    assert.deepEqual(result.sources, []);
    assert.deepEqual(result.conditional, []);
  }
});

test('a directory named like an instruction file neither crashes nor shadows (negative scoping test)', async (t) => {
  const repo = history(t, [{ 'src/AGENTS.md': 'real rules', 'src/AGENTS.override.md/keep.txt': 'not an instruction file', 'src/a.ts': '' }]);
  for (const view of [undefined, await treeView(repo.root, repo.oids[0])]) {
    const result = await explain({ agent: 'codex', root: repo.root, target: path.join(repo.root, 'src/a.ts'), view, targetIsFile: true });
    assert.deepEqual(result.sources.map((source) => source.path), ['src/AGENTS.md']);
    assert.deepEqual(result.unsafeSources, []);
  }
});

test('SARIF reports the running version', async () => {
  const { scanToSarif } = await import('../src/report.js');
  const { VERSION } = await import('../src/constants.js');
  const sarif = scanToSarif({ issues: [] });
  assert.equal(sarif.runs[0].tool.driver.version, VERSION);
});

test('a directory @reference no longer aborts the run', async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'CLAUDE.md': 'old' }, { 'CLAUDE.md': 'See @docs for details' }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.equal(agentOf(result, 'claude').counts.text, result.targets);
});

test('a symlinked instruction file pointing outside the repository is never read', { skip: process.platform === 'win32' }, async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'contextscope-secret-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'key'), 'PRIVATE-KEY-MATERIAL');
  const repo = history(t, [{ ...BASE_FILES }, { 'AGENTS.md': { link: path.join(outside, 'key') }, 'CLAUDE.md': { link: '../../etc/passwd' } }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  // Not read, but never reported as "unaffected": the agent itself would follow the link.
  assert.equal(agentOf(result, 'codex').counts.unverifiable, result.targets);
  assert.equal(agentOf(result, 'codex').counts.text, 0);
  assert.equal(agentOf(result, 'codex').affected, true);
  assert.equal(agentOf(result, 'claude').affected, true);
  assert.match(headline(result), /Codex outside-repository sources changed and were not read for 6 tracked files\./u);
  const cli = await run(['blast-radius', '--base', repo.oids[0], '--format', 'json'], repo.root);
  assert.equal(cli.code, 0);
  assert.ok(!cli.stdout.includes('PRIVATE-KEY-MATERIAL'));
  const explained = await run(['explain', 'src/auth/login.ts', '--agent', 'codex', '--json'], repo.root);
  assert.ok(!explained.stdout.includes('PRIVATE-KEY-MATERIAL'));
  assert.deepEqual(JSON.parse(explained.stdout).unsafeSources, [{ path: 'AGENTS.md', reason: 'resolves outside repository' }]);
});

test('targets are files: a path that was a directory at base is resolved as a file', async (t) => {
  const repo = history(t, [
    { 'tools/AGENTS.md': 'tools', 'tools/Makefile/AGENTS.md': 'was a directory' },
    { 'tools/Makefile/AGENTS.md': null, 'tools/Makefile': 'all:' }
  ]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  assert.equal(changesOf(result, 'codex')['tools/Makefile'], undefined);
  assert.equal(result.removedTargets, 1);
  // Same, with the extensionless file as the only file in its directory, so it
  // is the first target resolved there and the per-directory cache cannot mask it.
  const alone = history(t, [{ 'bin/run/AGENTS.md': 'was a directory' }, { 'bin/run/AGENTS.md': null, 'bin/run': '#!/bin/sh' }]);
  const solo = await blastRadius({ root: alone.root, base: alone.oids[0], head: alone.oids[1] });
  assert.deepEqual(changesOf(solo, 'codex'), {});
});

test('submodules are not targets and uncommitted edits are invisible', async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'AGENTS.md': 'v1' }, { 'AGENTS.md': 'v2' }]);
  sh(repo.root, ['update-index', '--add', '--cacheinfo', `160000,${'2'.repeat(40)},vendor/lib`]);
  sh(repo.root, ['commit', '-q', '-m', 'gitlink']);
  fs.writeFileSync(path.join(repo.root, 'AGENTS.md'), 'dirty working tree');
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: 'HEAD' });
  assert.equal(result.targets, 5);
  assert.equal(agentOf(result, 'codex').counts.text, 5);
  const same = await blastRadius({ root: repo.root, base: 'HEAD', head: 'HEAD' });
  assert.ok(same.agents.every((item) => item.changes.length === 0));
});

test('--merge-base compares against the fork point, not the moved base branch', async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'AGENTS.md': 'v1' }]);
  sh(repo.root, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo.root, 'CLAUDE.md'), 'feature rules');
  sh(repo.root, ['add', '-A']);
  sh(repo.root, ['commit', '-q', '-m', 'feature']);
  sh(repo.root, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(repo.root, 'AGENTS.md'), 'v2 on main');
  sh(repo.root, ['commit', '-q', '-am', 'main moves']);
  const twoDot = await blastRadius({ root: repo.root, base: 'main', head: 'feature' });
  const threeDot = await blastRadius({ root: repo.root, base: 'main', head: 'feature', useMergeBase: true });
  assert.equal(agentOf(twoDot, 'codex').affected, true, 'two-dot sees main\'s unrelated change');
  assert.equal(agentOf(threeDot, 'codex').affected, false);
  assert.equal(agentOf(threeDot, 'claude').affected, true);
  assert.equal(threeDot.base.commit, repo.oids[0]);
});

test('no hook, external diff or textconv driver runs', { skip: process.platform === 'win32' }, async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'AGENTS.md': 'v1' }, { 'AGENTS.md': 'v2', '.gitattributes': '* diff=evil\n' }]);
  const marker = path.join(repo.root, '..', `${path.basename(repo.root)}-pwned`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const script = `#!/bin/sh\ntouch "${marker}"\n`;
  fs.writeFileSync(path.join(repo.root, '.git', 'hooks', 'post-checkout'), script, { mode: 0o755 });
  fs.writeFileSync(path.join(repo.root, '.git', 'evil.sh'), script, { mode: 0o755 });
  sh(repo.root, ['config', 'diff.evil.command', path.join(repo.root, '.git', 'evil.sh')]);
  sh(repo.root, ['config', 'diff.evil.textconv', path.join(repo.root, '.git', 'evil.sh')]);
  const result = await run(['blast-radius', '--base', 'HEAD~1'], repo.root);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false);
});

test('repository-controlled path names cannot forge lines or break Markdown code spans', { skip: process.platform === 'win32' && 'Windows forbids these file names' }, async (t) => {
  const nasty = 'src/a\nFAKE LINE\u001b[31m`x`.ts';
  const repo = history(t, [{ 'AGENTS.md': 'v1', [nasty]: 'x' }, { 'AGENTS.md': 'v2' }]);
  const result = await blastRadius({ root: repo.root, base: repo.oids[0], head: repo.oids[1] });
  const text = renderBlastText(result);
  const markdown = renderBlastMarkdown(result);
  for (const output of [text, markdown]) {
    assert.ok(!output.includes('\u001b'), 'escape byte must not reach output');
    assert.ok(!output.split('\n').some((line) => line.startsWith('FAKE LINE')), 'path must not start a new line');
  }
  assert.ok(markdown.includes('`` src/a\\u000aFAKE LINE\\u001b[31m`x`.ts ``'));
});

test('CLI: formats, exit codes and argument errors', async (t) => {
  const repo = history(t, [{ ...BASE_FILES, 'AGENTS.md': 'v1' }, { 'AGENTS.md': 'v2' }, { 'docs/guide.md': 'unrelated' }]);
  const text = await run(['blast-radius', '--base', 'HEAD~2', '--head', 'HEAD~1'], repo.root);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /Effective Codex instructions changed for 5 tracked files\./u);

  const json = JSON.parse((await run(['blast-radius', '--base', 'HEAD~2', '--format', 'json'], repo.root)).stdout);
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.kind, 'blast-radius');
  assert.equal(json.base.commit, repo.oids[0]);

  const markdown = await run(['blast-radius', '--base', 'HEAD~2', '--format', 'markdown'], repo.root);
  assert.match(markdown.stdout, /It does not show that a model will behave differently\./u);

  assert.equal((await run(['blast-radius', '--base', 'HEAD~2', '--fail-on-change'], repo.root)).code, 1);
  assert.equal((await run(['blast-radius', '--base', 'HEAD~1', '--fail-on-change'], repo.root)).code, 0, 'unrelated change only');
  fs.mkdirSync(path.join(repo.root, '.cursor/rules'), { recursive: true });
  fs.writeFileSync(path.join(repo.root, '.cursor/rules/maybe.mdc'), '---\ndescription: "db"\n---\nmaybe');
  sh(repo.root, ['add', '-A']);
  sh(repo.root, ['commit', '-q', '-m', 'conditional only']);
  const conditional = await run(['blast-radius', '--base', 'HEAD~1', '--fail-on-change', '--format', 'json'], repo.root);
  assert.equal(conditional.code, 0, 'conditional-only change must not fail the gate');
  assert.ok(JSON.parse(conditional.stdout).agents.find((item) => item.agent === 'cursor').counts.conditional > 0);

  const missing = await run(['blast-radius'], repo.root);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /requires --base/u);
  const bad = await run(['blast-radius', '--base', 'no-such-ref'], repo.root);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /does not resolve to a commit/u);
  const option = await run(['blast-radius', '--base', '--upload-pack=touch /tmp/x'], repo.root);
  assert.equal(option.code, 2);
  const twice = await run(['blast-radius', '--base', 'HEAD', '--base', 'HEAD~1'], repo.root);
  assert.equal(twice.code, 2);
  assert.match(twice.stderr, /more than once/u);
  const format = await run(['blast-radius', '--base', 'HEAD', '--format', 'sarif'], repo.root);
  assert.equal(format.code, 2);
});
