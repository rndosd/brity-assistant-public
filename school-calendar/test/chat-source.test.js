'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { loadChatSource } = require('../chat-source');

async function setup(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'calendar-chat-source-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data'), inboxDir = path.join(root, 'inbox');
  const notes = path.join(inboxDir, 'notes'), tasks = path.join(dataDir, 'tasks.json');
  await fs.mkdir(notes, { recursive: true });
  await fs.mkdir(dataDir);
  const write = (id, fields = {}) => fs.writeFile(path.join(notes, id + '.json'), '\uFEFF' +
    JSON.stringify({ id, title: '가상 쪽지', sender: '교무부', datetime: '2026-12-17 08:30',
      verified: true, body: '계획서 회신', ...fields }));
  return { notes, tasks, write, dataDir, inboxDir, read: () => loadChatSource({ inboxDir, dataDir }) };
}

test('업무가 없는 원문과 첨부 이름도 읽고 앱 파일을 만들지 않는다', async t => {
  const { write, read, dataDir, inboxDir } = await setup(t);
  const dest = path.join(inboxDir, 'files', 'a_1', '자료.xlsx');
  await write('a_1', { saved: [{ name: '자료.xlsx', path: dest }],
    files: ['자료.xlsx', '미수집.pdf'], attachCount: 3, source: 'goe', attachStatus: 'partial' });
  const { notes, tasks } = await read();
  assert.deepEqual(tasks, []);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].body, '계획서 회신');
  assert.deepEqual(notes[0].attachments, [{ name: '자료.xlsx', path: dest }, { name: '미수집.pdf', path: '' }]);
  assert.equal(notes[0].attachCount, 3);
  assert.deepEqual(notes[0].goeAttachments, { count: 3, status: 'partial' });
  assert.deepEqual(await fs.readdir(dataDir), []);
  assert.deepEqual(await fs.readdir(inboxDir), ['notes']);
});

test('배열과 버전 1 업무 중 직접 만든 일과 확인된 원문에 연결한 일만 읽는다', async t => {
  const { write, read, tasks } = await setup(t);
  await write('valid');
  await write('pending', { verified: false });
  const rows = ['valid', null, 'pending', 'missing', null, null].map(noteId =>
    ({ id: randomUUID(), noteId, title: '업무', memo: '개별 메모', done: false }));
  rows[4].chatSource = { roomKey: 'room' };
  rows[5].candidate = { discarded: true };
  for (const data of [rows, { version: 1, tasks: rows, chatProgress: {} }]) {
    const raw = '\uFEFF' + JSON.stringify(data);
    await fs.writeFile(tasks, raw);
    assert.deepEqual((await read()).tasks, rows.slice(0, 2));
    assert.equal(await fs.readFile(tasks, 'utf8'), raw);
  }
});

test('파일명·식별자 불일치와 미확인·임시 원문은 검색에 포함하지 않는다', async t => {
  const { write, read, notes } = await setup(t);
  await write('ok', { files: '이름만.pdf' });
  await write('broken', { id: 'elsewhere' });
  await write('bad.name');
  await write('unverified', { verified: undefined });
  await write('tmp', { placeholder: true });
  await fs.writeFile(path.join(notes, 'partial.json'), '{');
  const result = await read();
  assert.deepEqual(result.notes.map(n => n.id), ['ok']);
  assert.deepEqual(result.notes[0].attachments, [{ name: '이름만.pdf', path: '' }]);
});

test('첨부 메타데이터에 다른 쪽지나 외부 파일 경로를 남기지 않는다', async t => {
  const { write, read, inboxDir, tasks } = await setup(t);
  const paths = ['../escape.pdf', tasks, path.join(inboxDir, 'files', 'other', 'a.pdf'), 'a.pdf:stream'];
  await write('test', { saved: paths.map((file, index) => ({ name: index + '.pdf', path: file, originalPath: tasks })) });
  const { notes } = await read();
  assert.deepEqual(notes[0].attachments, paths.map((_, index) => ({ name: index + '.pdf', path: '' })));
});

test('쪽지 폴더를 바깥 디렉터리로 연결한 경우 거절한다', async t => {
  const { notes, read, dataDir } = await setup(t);
  await fs.rmdir(notes);
  await fs.symlink(dataDir, notes, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(read, /쪽지 폴더/);
});

test('다른 파일의 하드 링크를 쪽지 원문이나 업무 목록으로 사용하지 않는다', async t => {
  const { notes, read, tasks, dataDir } = await setup(t);
  const outside = path.join(dataDir, 'unrelated.json');
  await fs.writeFile(outside, JSON.stringify({ id: 'alias', title: '가상', body: '연결 제외', verified: true }));
  await fs.link(outside, path.join(notes, 'alias.json'));
  assert.deepEqual(await read(), { notes: [], tasks: [] });
  await fs.link(outside, tasks);
  await assert.rejects(read, /업무 목록/);
});
