'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CalendarStore } = require('../store');
const { applySchoolAction } = require('../chat-school');

const id = 'homeroom|2026-12-14|1';
const second = 'homeroom|2026-12-14|2';
const base = [['국어', '수학', '과학', '음악', '체육'], ['미술', '', '', '', '']];
async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'school-chat-test-'));
  t.after(async () => {
    if (path.dirname(root) === temp && await fs.realpath(root) === root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const options = { dataDir: path.join(root, 'data'), inboxDir: path.join(root, 'inbox'), ruleSeed: path.join(root, 'rules.md') };
  await fs.mkdir(path.join(options.inboxDir, 'notes'), { recursive: true });
  await fs.writeFile(options.ruleSeed, '# 가상 자료');
  const reopen = async () => {
    const copy = new CalendarStore(options);
    await copy.init();
    return copy;
  };
  const store = await reopen();
  await store.setLessonPlan({ mode: 'homeroom', schedule: base, changes: { [second]: '체육' } });
  const file = async name => {
    const location = path.join(root, name);
    await fs.writeFile(location, '가상 학습지');
    return location;
  };
  const run = (op, fields, services) => applySchoolAction(store, { op, lesson_id: id, ...fields }, services);
  return { store, reopen, run, file };
}

test('한 교시만 변경·취소·복원하고 다른 교시와 기초 시간표·메모는 보존한다', async t => {
  const { run, store, reopen } = await fixture(t);
  await store.setLessonRecord(id, { memo: '토의' });
  assert.deepEqual(await run('change_lesson', { expected_cell: '국어', cell: '실과' }),
    { lesson_id: id, cell: '실과', overridden: true });
  assert.deepEqual(store.lessons.homeroom, base);
  assert.deepEqual((await reopen()).lessons.changes, { [second]: '체육', [id]: '실과' });
  await assert.rejects(run('restore_lesson', { expected_cell: '국어' }), { code: 'SCHOOL_CHANGED' });
  assert.equal((await run('change_lesson', { cell: '' })).cell, '');
  await assert.rejects(run('replace_lesson_memo', { memo: '누락' }), { code: 'SCHOOL_NOT_FOUND' });
  assert.deepEqual(await run('restore_lesson', { expected_cell: '' }), { lesson_id: id, cell: '국어', overridden: false });
  assert.equal(store.lessonRecord(id).memo, '토의');
  assert.deepEqual(store.lessons.changes, { [second]: '체육' });
});

test('수업 메모를 바꾸고 비우되 앱이나 다른 채팅이 먼저 수정하면 덮어쓰지 않는다', async t => {
  const { run, store, reopen } = await fixture(t);
  const prior = store.setLessonRecord(id, { memo: '교실에서 입력' });
  await assert.rejects(run('replace_lesson_memo', { expected_memo: '', memo: '수정' }), { code: 'SCHOOL_CHANGED' });
  await prior;
  const requests = ['첫 메모', '두 번째'].map(memo => run('replace_lesson_memo', { expected_memo: '교실에서 입력', memo }));
  const results = await Promise.allSettled(requests);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, 'SCHOOL_CHANGED');
  assert.equal((await reopen()).lessonRecord(id).memo, '첫 메모');
  assert.equal((await run('replace_lesson_memo', { expected_memo: '첫 메모', memo: '' })).cleared, true);
  assert.equal(store.lessonRecord(id).memo, '');
});

test('시간표 통째 변경, 다른 모드, 주말, 잘못된 날짜·교시, 잘리는 값은 거절한다', async t => {
  const { run, store } = await fixture(t);
  const before = store.lessons;
  for (const lesson_id of ['subject|2026-12-14|1', 'homeroom|2026-12-13|1', 'homeroom|2026-02-30|2',
    'homeroom|2026-12-14|13', 'homeroom|2026-12-14|01', '__proto__']) {
    await assert.rejects(run('change_lesson', { lesson_id, cell: '음악' }), { code: 'SCHOOL_INVALID' });
  }
  for (const fields of [{ cell: null }, { cell: '수학', schedule: [] }, { cell: '가'.repeat(41) }]) {
    await assert.rejects(run('change_lesson', fields), { code: 'SCHOOL_INVALID' });
  }
  await assert.rejects(run('replace_lesson_memo', { memo: '나'.repeat(4001) }), { code: 'SCHOOL_INVALID' });
  assert.equal(store.lessons, before);
});

test('수업 자료 한 건만 교체하고 원본과 다른 자료는 유지하며 응답에 경로가 없다', async t => {
  const { run, store, file, reopen } = await fixture(t);
  const [old, other, fresh] = await Promise.all(['기존.txt', '유지.txt', '수정.txt'].map(file));
  await store.setLessonRecord(id, { memo: '학습지' });
  await store.addLessonFiles(id, [old, other]);
  const args = { index: 0, expected_name: '기존.txt', file_id: 'token-1' };
  const services = { resolveFile: token => token === args.file_id ? fresh : null };
  const runFile = patch => run('replace_lesson_file', { ...args, ...patch }, services);
  await assert.rejects(runFile({ file_id: fresh }), { code: 'SCHOOL_FILE' });
  await assert.rejects(runFile({ path: fresh }), { code: 'SCHOOL_INVALID' });
  await assert.rejects(runFile({ file_id: 'unknown' }), { code: 'SCHOOL_FILE' });
  await assert.rejects(runFile({ index: 1 }), { code: 'SCHOOL_CHANGED' });
  assert.deepEqual(await runFile(), { lesson_id: id, index: 0, name: '수정.txt', saved: true });
  await assert.rejects(runFile(), { code: 'SCHOOL_CHANGED' });
  const record = (await reopen()).lessonRecord(id);
  assert.deepEqual(record.files.map(f => f.path), [fresh, other]);
  assert.equal(record.memo, '학습지');
  assert.equal(await fs.readFile(old, 'utf8'), '가상 학습지');
});

test('급식은 지정일만 조회하고 학교 미설정·빈 식단·서비스 오류를 구분한다', async () => {
  const date = '2026-12-14';
  const fetch = (todayMeal, day = date) => applySchoolAction({}, { op: 'get_meal', date: day }, { todayMeal });
  const meal = { kind: '중식', items: ['쌀밥', '된장국'], kcal: '610 kcal' };
  assert.deepEqual(await fetch(day => ({ date: day, meals: [{ ...meal, extra: '비공개' }] })), { date, meals: [meal] });
  assert.deepEqual(await fetch(() => ({ date, meals: [] })), { date, meals: [] });
  await assert.rejects(fetch(() => null), { code: 'SCHOOL_NOT_CONFIGURED' });
  await assert.rejects(fetch(() => { throw new Error('비공개'); }), e => e.code === 'SCHOOL_MEAL' && !e.message.includes('비공개'));
  await assert.rejects(fetch(() => null, '2026-02-30'), { code: 'SCHOOL_INVALID' });
});
