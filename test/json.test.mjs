// View-level --json: one structured document, rows mapping 1:1 onto text lines.
// Calls snap.py directly (npm wrapper adds nothing here); PI_SNAP_PYTHON overrides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const snap = fileURLToPath(new URL('../snap.py', import.meta.url));
const python = process.env.PI_SNAP_PYTHON || 'python';
const msg = (id, message) => ({ type: 'message', id, message });
const call = (name, args, id = 'call') => ({ type: 'toolCall', id, name, arguments: args });
const sourceRows = entries => entries.map((entry, i) => ({ parentId: i ? entries[i - 1].id : null, ...entry }));
const invoke = (entries, args = []) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi snap json '));
  try {
    const file = path.join(dir, 'session file.jsonl');
    writeFileSync(file, sourceRows(entries).map(e => JSON.stringify(e)).join('\n'));
    return spawnSync(python, [snap, file, ...args], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const output = (entries, args = []) => {
  const result = invoke(entries, args);
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
};
const view = (entries, args = []) => JSON.parse(output(entries, args));
const textRows = out => out.split(/\r?\n/).filter(line => /^\s*~?\[\s*\d+\] /.test(line));
// [n] time [tags] body — time is HH:MM:SS or "YYYY-MM-DD HH:MM:SS" across dates.
const rowRegex = /^\s*~?\[\s*(\d+)\] ((?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}|--:--:--) \[(.*?)\] (.*)$/;

// Multi-row hosts: one batch with a partially unknown clock, one persisted
// before its execution times (conflict). Both keep every row under source n.
const hostPartial = { type: 'custom_message', id: 'host', customType: 'capability-prefetch',
  timestamp: '2026-10-13T00:05:00.000Z', content: 'RECOMMENDATION',
  details: { prefetch: { rounds: [{ messages: [
    { role: 'assistant', timestamp: '2026-10-13T00:04:00.000Z',
      content: [{ type: 'text', text: 'HOST PROSE' }, call('bash', { command: 'actual-command' })] },
    { role: 'toolResult', toolCallId: 'call', toolName: 'bash', isError: false, content: 'HOST RESULT' },
  ] }] } } };
const hostConflict = { type: 'custom_message', id: 'conflict', customType: 'capability-prefetch',
  timestamp: '2026-10-13T00:00:30.000Z', content: 'LATE BATCH',
  details: { prefetch: { rounds: [{ messages: [
    { role: 'assistant', timestamp: '2026-10-13T00:04:00.000Z', content: [call('bash', { command: 'late' })] },
    { role: 'toolResult', toolCallId: 'call', toolName: 'bash', content: 'LATE RESULT',
      timestamp: '2026-10-13T00:04:01.000Z' },
  ] }] } } };
const fixture = () => [
  { type: 'session', version: 3, id: 'session', timestamp: '2026-10-13T00:00:00Z' },
  msg('u', { role: 'user', content: '中文请求', timestamp: '2026-10-13T00:01:00.000Z' }),
  msg('a', { role: 'assistant', timestamp: '2026-10-13T00:02:00.000Z', content: [
    { type: 'thinking', thinking: 'THOUGHT' },
    { type: 'text', text: 'RESPONSE' },
    call('delegate', { task: 'work', content: 'PAYLOAD' }),
  ] }),
  msg('r', { role: 'toolResult', toolCallId: 'call', toolName: 'delegate', isError: false,
    timestamp: '2026-10-13T00:03:00.000Z',
    content: [{ type: 'text', text: 'RESULT BODY' }, { type: 'image', data: 'IMAGE DATA' }] }),
  { ...hostPartial },
  { ...hostConflict },
  { type: 'future-event', id: 'future', arbitrary: [null, false, 0, '', [], {}] },
];

test('view-level --json is one parseable document with session metadata', () => {
  const doc = view(fixture(), ['--json']);
  assert.equal(doc.session.id, 'session');
  assert.match(doc.session.date, /^\d{4}-\d{2}-\d{2} [+-]\d{4}$/);
  const keys = ['n', 'time', 'tags', 'body', 'truncated', 'cut', 'note'];
  assert.ok(Array.isArray(doc.rows) && doc.rows.length > 0);
  for (const row of doc.rows) {
    assert.deepEqual(Object.keys(row), keys);
    assert.ok(Number.isInteger(row.n) && row.n >= 1, row.n);
    assert.match(row.time, /^(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}$|--:--:--$/);
    assert.equal(typeof row.tags, 'string');
    assert.equal(typeof row.body, 'string');
    assert.equal(typeof row.truncated, 'boolean');
    assert.ok(Number.isInteger(row.cut) && row.cut >= 0);
    assert.ok(row.note === null || typeof row.note === 'string');
  }
  assert.ok(view(fixture(), ['--json', '--view', 'story']).rows.some(r => r.body.includes('中文请求')));
  assert.deepEqual(view(fixture(), ['--only', 'customType:nope', '--json']).rows, []);
});

test('default view is story; full restores unfiltered display', () => {
  assert.deepEqual(view(fixture(), ['--json']), view(fixture(), ['--json', '--view', 'story']));
  const fullRows = view(fixture(), ['--json', '--view', 'full']).rows;
  const fullBodies = fullRows.map(r => r.body).join('\n');
  for (const text of ['THOUGHT', 'delegate', 'RESULT BODY', 'IMAGE DATA', 'RECOMMENDATION', 'LATE BATCH']) {
    assert.ok(fullBodies.includes(text), text);
  }
  assert.ok(fullRows.some(row => row.tags.includes('future-event')));
});

test('rows align 1:1 with text lines: count, n, time, tags, body under the same filters', () => {
  const combos = [
    [[], 0], // default view is story: unlimited bodies, machinery hidden
    [['--view', 'story'], 0],
    [['--view', 'trace'], 300],
    [['--only', 'role:user,role:assistant', '--exclude', 'type:image', '--max-chars', '40'], 40],
    [['--only', 'role:toolResult'], 300],
    [['--tail', '3'], 300],
    [['--all-branches'], 300],
  ];
  for (const [args, limit] of combos) {
    const doc = view(fixture(), [...args, '--json']);
    const lines = textRows(output(fixture(), args));
    assert.equal(doc.rows.length, lines.length, args.join(' '));
    doc.rows.forEach((row, i) => {
      const parsed = lines[i].match(rowRegex);
      assert.ok(parsed, lines[i]);
      const [, n, time, tags, rest] = parsed;
      assert.equal(row.n, Number(n), `${args.join(' ')} row ${i}`);
      assert.equal(row.time, time, `${args.join(' ')} row ${i}`);
      assert.equal(row.tags, tags, `${args.join(' ')} row ${i}`);
      let expected = row.truncated ? row.body.slice(0, limit) : row.body;
      if (row.truncated) expected += ` …(+${row.cut}c)`;
      if (row.note) expected += ` ${row.note}`;
      assert.equal(rest, expected, `${args.join(' ')} row ${i}`);
    });
  }
});

test('row numbers are pre-filter source numbers, repeated once per text line', () => {
  const doc = view(fixture(), ['--view', 'full', '--only', 'role:toolResult', '--json']);
  assert.deepEqual(doc.rows.map(r => r.n), [4, 4, 5, 6]); // not renumbered 1..4
  const single = view([hostPartial], ['--view', 'full', '--max-chars', '0', '--json']);
  assert.ok(single.rows.length >= 3);
  assert.ok(single.rows.every(r => r.n === 1));
});

test('truncated/cut describe the max-chars cut; body keeps the full flattened text', () => {
  const body = '长'.repeat(1000);
  const entries = [fixture()[0], msg('long', { role: 'user', content: body, timestamp: '2026-10-13T00:01:00.000Z' })];
  const row = view(entries, ['--json', '--max-chars', '300']).rows.find(r => r.n === 2);
  assert.equal(row.body, body);
  assert.equal(row.truncated, true);
  assert.equal(row.cut, 700);
  assert.match(output(entries, ['--max-chars', '300']), /…\(\+700c\)/);
  const whole = view(entries, ['--json', '--max-chars', '0']).rows.find(r => r.n === 2);
  assert.equal(whole.truncated, false);
  assert.equal(whole.cut, 0);
  assert.equal(whole.body, body);
  for (const row of view(fixture(), ['--view', 'story', '--json']).rows) {
    assert.equal(row.truncated, false); // story defaults to unlimited bodies
    assert.equal(row.cut, 0);
  }
});

test('notes surface time diagnostics without leaking into the body', () => {
  const notes = view(fixture(), ['--view', 'full', '--json', '--max-chars', '0']).rows.filter(r => r.note).map(r => r.note);
  assert.ok(notes.includes('[部分时间未知]'), notes.join('|'));
  assert.ok(notes.includes('[时间冲突]'), notes.join('|'));
});

test('entry --json still returns the raw record unchanged', () => {
  const entries = fixture();
  assert.deepEqual(JSON.parse(output(entries, ['2', '--json'])), sourceRows(entries)[1]);
  assert.deepEqual(JSON.parse(output(entries, ['a', '--json'])), sourceRows(entries)[2]);
});

test('--json composes with range and time filters like the text view', () => {
  const entries = fixture();
  const since = view(entries, ['--view', 'full', '--json', '--since', 'r']);
  assert.ok(since.rows.length > 0 && since.rows.every(r => r.n >= 4));
  const timed = view(entries, ['--view', 'full', '--json', '--since-time', '2026-10-13T00:02:30+00:00',
    '--before-time', '2026-10-13T00:04:30+00:00']);
  // r 有两个 content part；host/conflict 各展开出外层行 + 批次内行。
  assert.deepEqual(timed.rows.map(r => r.n), [4, 4, 5, 5, 5, 5, 6, 6, 6]);
});

test('--fork, --list-types and bare --json stay rejected; runtime errors keep stdout clean', () => {
  for (const args of [['2', '--json', '--fork', 'unused.jsonl'],
    ['--list-types', '--json'], ['3', '--json', '--max-chars', '10']]) {
    const result = invoke(fixture(), args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /error/, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
  }
  const bare = spawnSync(python, [snap, '--json'], { encoding: 'utf8' });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--json/);
  assert.equal(bare.stdout, '');
  const runtime = invoke(fixture(), ['--since', 'no-such-record', '--json']);
  assert.equal(runtime.status, 1);
  assert.match(runtime.stderr, /找不到记录/);
  assert.equal(runtime.stdout, '');
});
