// Gate G-5: plants one fault at a time in a scratch copy and checks that the
// test suite fails. Usage: node scripts/mutation.js [--seeds N] [--only ID]
// A surviving mutant is a gap in the tests, not in the code.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const seeds = args.includes('--seeds') ? args[args.indexOf('--seeds') + 1] : '6';
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;

export const MUTANTS = [
  ['M01', 'src/blast.js', 'if (before.text !== after.text) return CHANGE.TEXT;\n  if (before.provenance !== after.provenance) return CHANGE.PROVENANCE;', 'if (before.provenance !== after.provenance) return CHANGE.PROVENANCE;\n  if (before.text !== after.text) return CHANGE.TEXT;', 'provenance checked before text'],
  ['M02', 'src/blast.js', 'if (before.conditional !== after.conditional) return CHANGE.CONDITIONAL;', '', 'conditional changes ignored'],
  ['M03', 'src/blast.js', 'DIRECTORY_SCOPED.has(agent) ?', 'true ?', 'glob profiles cached per directory'],
  ['M04', 'src/blast.js', '`${agent}\\0dir\\0${path.posix.dirname(rel)}`', '`${agent}\\0dir\\0`', 'one cache entry per agent'],
  ['M05', 'src/blast.js', "provenance: JSON.stringify(profile.sources.map((source) => source.path)),", 'provenance: String(profile.sources.length),', 'provenance compares counts only'],
  ['M06', 'src/blast.js', 'affected: counts[CHANGE.TEXT] + counts[CHANGE.PROVENANCE] > 0,', 'affected: counts[CHANGE.TEXT] + counts[CHANGE.PROVENANCE] + counts[CHANGE.CONDITIONAL] > 0,', 'conditional-only marks agent affected'],
  ['M07', 'src/blast.js', "{ view, targetIsFile: true }", '{ view }', 'target file hint dropped'],
  ['M08', 'src/blast.js', '.filter((change) => classifyInstructionFile(change.path) || (change.from && classifyInstructionFile(change.from)))', '.filter((change) => classifyInstructionFile(change.path))', 'rename-from side ignored'],
  ['M09', 'src/git.js', 'if (resolved.length === 0) return leave(', 'if (resolved.length === -1) return leave(', '.. at root does not leave'],
  ['M10', 'src/git.js', "        resolved.pop();\n        const fromTarget", '        const fromTarget', 'relative link resolved from the link, not its directory'],
  ['M11', 'src/git.js', 'if (hops > MAX_LINK_HOPS) return { kind: \'missing\' };', 'if (hops > 0) return { kind: \'missing\' };', 'symlinks never followed'],
  ['M12', 'src/git.js', "part.probed && part.name !== ''", "false && part.name !== ''", 'narrowed outside rule reverted'],
  ['M13', 'src/git.js', "if (r.kind === 'outside') return true;", "if (r.kind === 'outside') return false;", 'outside links treated as absent'],
  ['M14', 'src/git.js', 'if (below.some((name) => ignored.has(name))) continue;', '', 'walk ignore list not applied'],
  ['M15', 'src/git.js', 'if (!REGULAR_MODES.has(entry.mode) || !rel.startsWith(prefix)) continue;', 'if (!rel.startsWith(prefix)) continue;', 'walk lists symlinks'],
  ['M16', 'src/git.js', '    if (entry.mode === SUBMODULE_MODE) dirs.add(rel);\n', '', 'submodule not an empty directory'],
  ['M17', 'src/git.js', "return entry && REGULAR_MODES.has(entry.mode) ? entry : null;", 'return entry ?? null;', 'symlink entries read as files'],
  ['M18', 'src/view.js', 'if (!isWithin(await view.rootReal(), real)) return { status: \'outside\' };', '', 'outside guard removed (security)'],
  ['M19', 'src/view.js', "if (kind === 'file' && !(await view.isFile(abs))) return { status: 'not-file' };", '', 'directory treated as file'],
  ['M20', 'src/profiles.js', "ctx.view.memo('copilot-rules'", "ctx.view.memo('cursor-rules'", 'memo key collision between profiles'],
  ['M21', 'src/profiles.js', "      if (!loaded.present) continue;\n", "      if (!loaded.source) continue;\n", 'outside override no longer shadows'],
  ['M22', 'src/blast-render.js', '[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]', '[\\u0000-\\u0009\\u000b-\\u001f]', 'newline not escaped'],
  ['M23', 'src/blast-render.js', "const fence = '`'.repeat(longest + 1);", "const fence = '`';", 'code-span fence not widened'],
  ['M24', 'src/cli.js', 'return options.failOnChange && result.agents.some((item) => item.affected) ? 1 : 0;', 'return options.failOnChange && result.agents.some((item) => item.changes.length) ? 1 : 0;', 'fail-on-change counts conditional'],
  ['M25', 'src/git.js', "['diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', base, head, '--']", "['diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', base, head, '--']", 'rename detection off'],
  ['M27', 'src/blast.js', 'if (before.unverifiable !== after.unverifiable) return CHANGE.UNVERIFIABLE;', '', 'unread outside sources reported as unaffected'],
  ['M28', 'src/blast.js', "...(profile.unsafeReferences ?? []).map((item) => `reference\\0${item.source}\\0${item.ref}`)", '', 'unsafe references ignored'],
  ['M26', 'src/references.js', "      if (state.status === 'outside') {", "      if (false) {", 'outside reference read']
];

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contextscope-mut-'));
  for (const item of ['src', 'test', 'scripts', 'package.json']) fs.cpSync(path.join(repo, item), path.join(dir, item), { recursive: true });
  return dir;
}

const rows = [];
for (const [id, file, find, replace, label] of MUTANTS) {
  if (only && id !== only) continue;
  const dir = scratch();
  try {
    const target = path.join(dir, file);
    const source = fs.readFileSync(target, 'utf8');
    const count = source.split(find).length - 1;
    if (count !== 1) {
      rows.push([id, 'INVALID', label, `pattern found ${count} times`]);
      continue;
    }
    fs.writeFileSync(target, source.replace(find, replace));
    const result = spawnSync(process.execPath, ['--test', '--test-timeout=120000'], {
      cwd: dir,
      env: { ...process.env, ORACLE_SEEDS: seeds },
      encoding: 'utf8',
      timeout: 15 * 60 * 1000
    });
    const failed = /^# fail (\d+)/mu.exec(result.stdout)?.[1];
    const killed = result.status !== 0;
    rows.push([id, killed ? 'KILLED' : 'SURVIVED', label, killed ? `${failed ?? '?'} failing` : 'all tests pass']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.stdout.write(`${rows.at(-1).join(' | ')}\n`);
}

const survivors = rows.filter((row) => row[1] !== 'KILLED');
process.stdout.write(`\n${rows.length - survivors.length}/${rows.length} mutants killed\n`);
process.exitCode = survivors.length ? 1 : 0;
