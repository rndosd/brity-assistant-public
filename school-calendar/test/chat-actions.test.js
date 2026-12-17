'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CalendarStore } = require('../store');
const { applyTaskAction } = require('../chat-actions');

async function setup(t, withNote = false) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'calendar-action-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data'), inboxDir = path.join(root, 'inbox');
  const notes = path.join(inboxDir, 'notes');
  await fs.mkdir(notes, { recursive: true });
  if (withNote) {
    const note = { id: 'sample', title: '회신 및 기안', sender: '가상 교무부', datetime: '2026-12-15 09:00',
      verified: true, body: '자료 회신 후 별도 기안', saved: [] };
    await fs.writeFile(path.join(notes, 'sample.json'), JSON.stringify(note));
  }
  async function open() {
    const store = new CalendarStore({ dataDir, inboxDir });
    await store.init();
    await store.refresh();
    return store;
  }
  const store = await open();
  const task = withNote ? await store.update(store.tasks[0].id, { type: '할 일', reply: true, dates: [
    { date: '2026-12-17', label: '신청 현황 회신', kind: '까지' },
    { date: '2026-12-18', label: '내부 기안', kind: '까지' }
  ] }) : await store.create({ title: '수업 자료 준비', due: '2026-12-17', memo: '준비물' });
  const act = (action, revision = store.getTask(task.id).revision) => applyTaskAction(store, task.id, revision, action);
  return { root, open, store, task, act };
}

test('제목과 날짜를 수정하고 중요도·상시를 한 번에 변경한다', async t => {
  const { act, store, task } = await setup(t);
  const edited = await act({ op: 'edit', title: '교구 점검', dates: [
    { date: '2026-12-21', label: '교구 점검', kind: '그날', time: '2교시' }
  ] });
  assert.equal(edited.title, '교구 점검');
  assert.equal(edited.dates[0].time, '2교시');
  const flagged = await act({ op: 'flags', importance: 2, pinned: true });
  assert.equal(flagged.important, true);
  assert.equal(flagged.importance, 2);
  assert.equal(flagged.pinned, true);
  assert.equal(flagged.revision, edited.revision + 1);
  await assert.rejects(act({ op: 'flags', importance: 3, pinned: false }));
  await assert.rejects(act({ op: 'edit', title: ' ', memo: '잘못된 필드' }));
  await assert.rejects(act({ op: 'edit', dates: [{ kind: '까지', date: '2026-02-30' }] }));
  assert.equal(store.getTask(task.id).revision, flagged.revision);
});

test('메모를 중복 추가하지 않고 충돌 시 최신 편집을 보존한다', async t => {
  const { act, task, store } = await setup(t);
  const append = { op: 'memo', mode: 'append', text: 'A4 30장' };
  const [first, stale] = await Promise.allSettled([act(append), act({ op: 'memo', mode: 'replace', text: '이전 메모' })]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(stale.status, 'rejected');
  assert.equal(first.value.memo, '준비물\nA4 30장');
  assert.equal((await act(append)).revision, first.value.revision);
  await assert.rejects(act({ ...append, text: '가'.repeat(4001) }));
  await assert.rejects(act({ op: 'repeat', every: 'week' }, task.revision));
  assert.equal(store.tasks.length, 1);
  assert.equal((await act({ op: 'memo', mode: 'replace', text: '교체' })).memo, '교체');
});

test('반복은 앱의 회차 생성과 해제 규칙을 따른다', async t => {
  const { act, store } = await setup(t);
  const repeated = await act({ op: 'repeat', every: 'week' });
  assert.equal(repeated.repeat.every, 'week');
  assert.ok(store.tasks.length > 1);
  const count = store.tasks.length;
  await act({ op: 'repeat', every: 'week' });
  assert.equal(store.tasks.length, count);
  const plain = await act({ op: 'repeat', every: 'none' });
  assert.equal(plain.repeat, undefined);
  assert.equal(store.tasks.length, 1);
});

test('마감 하나를 완료·취소하며 다른 마감은 유지한다', async t => {
  const { act } = await setup(t, true);
  const set = { op: 'done', index: 1, done: true };
  const first = await act(set);
  assert.deepEqual(first.dates.map(d => d.done), [false, true]);
  assert.equal((await act(set)).revision, first.revision);
  await assert.rejects(act({ op: 'done', done: true }));
  await assert.rejects(act({ ...set, index: 4 }));
  assert.deepEqual((await act({ ...set, done: false })).dates.map(d => d.done), [false, false]);
});

test('검증된 회신만 완료하고 같은 발송 근거를 다시 받아도 기안이나 취소 상태를 건드리지 않는다', async t => {
  const { act, task, open } = await setup(t, true);
  const receipt = { verified: true, noteId: 'sample', sentId: 'reply_1', sentAt: '2026-12-17T09:32:00+09:00' };
  const send = { op: 'reply_sent', index: 0, receipt };
  for (const bad of [{ verified: false }, { noteId: 'other' }, { sentId: 'sample' }, { sentAt: '' }]) {
    await assert.rejects(act({ ...send, receipt: { ...receipt, ...bad } }));
  }
  await assert.rejects(act({ ...send, index: 1 }));
  const changed = await act(send);
  assert.equal(changed.replied, true);
  assert.deepEqual(changed.dates.map(d => d.done), [true, false]);
  const reopened = await open();
  const replay = await applyTaskAction(reopened, task.id, task.revision, send);
  assert.equal(replay.revision, changed.revision);
  assert.equal(replay.replyReceipts.length, 1);
  await assert.rejects(applyTaskAction(reopened, task.id, changed.revision, { ...send, index: 1 }));
  const undo = await applyTaskAction(reopened, task.id, changed.revision, { op: 'done', done: false, index: 0 });
  assert.deepEqual((await applyTaskAction(reopened, task.id, undo.revision, send)).dates.map(d => d.done), [false, false]);
});

test('결과는 허용 폴더 안의 문서만 한 번 연결하며 실행 파일과 링크는 제외한다', async t => {
  const { act, store, root, task, open } = await setup(t);
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const file = path.join(project, '완성.xlsx');
  const outside = path.join(root, '외부.txt');
  const script = path.join(project, 'run.cmd');
  for (const name of [file, outside, script]) await fs.writeFile(name, '가상 자료');
  const link = p => act({ op: 'result', path: p });
  await assert.rejects(link(file));
  await store.setWorkProjectFolder(project);
  await fs.link(outside, path.join(project, '별칭.txt'));
  await fs.symlink(store.dataDir, path.join(project, '연결'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(store.dataDir, '시험.txt'), '가상 자료');
  for (const p of [outside, script, path.join(project, '별칭.txt'), path.join(project, '연결', '시험.txt')]) {
    await assert.rejects(link(p));
  }
  const linked = await link(file);
  assert.equal((await link(file)).revision, linked.revision);
  const saved = (await open()).getTask(task.id);
  assert.deepEqual(saved.resultFiles.map(item => item.name), ['완성.xlsx']);
  assert.equal(saved.dates[0].done, false);
});
