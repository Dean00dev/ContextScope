const DISPLAY = Object.freeze({ codex: 'Codex', claude: 'Claude', copilot: 'Copilot', cursor: 'Cursor', gemini: 'Gemini' });
const EXAMPLES = 20;
const SYMBOL = Object.freeze({ text: '~', unverifiable: '!', provenance: '>' });
const WORD = Object.freeze({ text: 'text', unverifiable: 'not read', provenance: 'moved' });
const BOUNDARY = 'ContextScope compares the modelled repository instruction sets of two commits. It does not show that a model will behave differently.';

// Paths come from the repository and may hold control characters or
// backticks. Escape controls so they cannot forge lines or terminal state,
// and fence code spans so backticks cannot break out of them.
export function printable(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`);
}

export function code(value) {
  const text = printable(value);
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function short(commit) {
  return commit.slice(0, 12);
}

export function headline(result) {
  const files = result.instructionFiles;
  const parts = [];
  if (files.length === 1) parts.push(`${code(files[0].path)} ${files[0].status === 'D' ? 'deleted' : 'changed'}.`);
  else if (files.length > 1) parts.push(`${files.length} instruction files changed.`);
  else parts.push('No instruction-surface files changed.');
  for (const item of result.agents) {
    const name = DISPLAY[item.agent] ?? item.agent;
    const { text, unverifiable, provenance } = item.counts;
    const clauses = [];
    if (text) clauses.push(`Effective ${name} instructions changed for ${plural(text, 'tracked file')}`);
    if (unverifiable) clauses.push(`${text ? 'outside-repository sources changed and were not read for' : `${name} outside-repository sources changed and were not read for`} ${text ? unverifiable : plural(unverifiable, 'tracked file')}${text ? ' more' : ''}`);
    if (provenance) clauses.push(`${text || unverifiable ? `sources moved without text change for ${provenance} more` : `${name} sources moved without text change for ${plural(provenance, 'tracked file')}`}`);
    parts.push(clauses.length ? `${clauses.join('; ')}.` : `${name} unaffected.`);
  }
  return parts.join(' ');
}

function statusLine(file) {
  return file.from ? `${file.status}  ${printable(file.from)} -> ${printable(file.path)}` : `${file.status}  ${printable(file.path)}`;
}

export function renderBlastText(result) {
  const lines = [
    `ContextScope blast radius — ${short(result.base.commit)}..${short(result.head.commit)}${result.base.mergeBase ? ' (merge base)' : ''}`,
    '',
    `Tracked files at head: ${result.targets}${result.removedTargets ? ` (${result.removedTargets} removed since base, not analysed)` : ''}`
  ];
  if (result.instructionFiles.length) {
    lines.push('', `Instruction files changed (${result.instructionFiles.length}):`);
    for (const file of result.instructionFiles) lines.push(`  ${statusLine(file)}`);
  }
  lines.push('', headline(result), '');
  const pad = (value, width) => String(value).padEnd(width);
  lines.push(`${pad('Agent', 9)} ${pad('Text', 6)} ${pad('Unread', 7)} ${pad('Moved', 6)} ${pad('Cond.', 6)} Certainty`);
  lines.push('-'.repeat(52));
  for (const item of result.agents) {
    lines.push(`${pad(item.agent, 9)} ${pad(item.counts.text, 6)} ${pad(item.counts.unverifiable, 7)} ${pad(item.counts.provenance, 6)} ${pad(item.counts.conditional, 6)} ${item.certainty}`);
  }
  for (const item of result.agents) {
    const shown = item.changes.filter((change) => change.change !== 'conditional');
    if (!shown.length) continue;
    lines.push('', `${DISPLAY[item.agent]}:`);
    for (const change of shown.slice(0, EXAMPLES)) lines.push(`  ${SYMBOL[change.change]} ${printable(change.path)}`);
    if (shown.length > EXAMPLES) lines.push(`  … ${shown.length - EXAMPLES} more (use --format json for all)`);
  }
  lines.push('', 'Key: ~ instruction text changed · ! sources outside the repository changed (not read) · > same text, different source files · Cond. = only not-proven-active rules changed', BOUNDARY);
  return `${lines.join('\n')}\n`;
}

export function renderBlastMarkdown(result) {
  const lines = [
    '# ContextScope blast radius',
    '',
    `Comparing \`${short(result.base.commit)}\`${result.base.mergeBase ? ' (merge base)' : ''} → \`${short(result.head.commit)}\` across ${plural(result.targets, 'tracked file')}.`,
    '',
    `> ${headline(result)}`,
    ''
  ];
  if (result.instructionFiles.length) {
    lines.push('## Instruction files changed', '');
    for (const file of result.instructionFiles) lines.push(`- \`${file.status}\` ${file.from ? `${code(file.from)} → ` : ''}${code(file.path)}`);
    lines.push('');
  }
  lines.push('## Per agent', '', '| Agent | Text changed | Outside, not read | Sources moved | Conditional only | Certainty |', '| --- | ---: | ---: | ---: | ---: | --- |');
  for (const item of result.agents) {
    lines.push(`| ${DISPLAY[item.agent]} | ${item.counts.text} | ${item.counts.unverifiable} | ${item.counts.provenance} | ${item.counts.conditional} | ${item.certainty} |`);
  }
  for (const item of result.agents) {
    const shown = item.changes.filter((change) => change.change !== 'conditional');
    if (!shown.length) continue;
    lines.push('', `<details><summary>${DISPLAY[item.agent]}: ${plural(shown.length, 'file')}</summary>`, '');
    for (const change of shown.slice(0, 100)) lines.push(`- ${WORD[change.change]} — ${code(change.path)}`);
    if (shown.length > 100) lines.push(`- … ${shown.length - 100} more`);
    lines.push('', '</details>');
  }
  lines.push('', `> ${BOUNDARY}`, '');
  return lines.join('\n');
}
