'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const lessons = require('./renderer/lesson-model');
const { validDate } = require('./renderer/task-model');

const fields = {
  replace_lesson_memo: ['lesson_id', 'memo', 'expected_memo'],
  change_lesson: ['lesson_id', 'cell', 'expected_cell'],
  restore_lesson: ['lesson_id', 'expected_cell'],
  replace_lesson_file: ['lesson_id', 'index', 'expected_name', 'file_id'],
  get_meal: ['date']
};
const messages = {
  INVALID: '수업 번호와 요청 내용을 확인해 주세요.',
  NOT_FOUND: '해당 교시에 수업이 없습니다.',
  CHANGED: '수업 내용이 바뀌었습니다. 다시 조회해 주세요.',
  FILE: '이 대화에서 허용한 수업 자료를 선택해 주세요.',
  NOT_CONFIGURED: '캘린더에서 학교를 먼저 설정해 주세요.',
  MEAL: '급식을 조회하지 못했습니다.',
  SAVE: '수업 변경을 저장하지 못했습니다.'
};
class SchoolError extends Error {
  constructor(kind) {
    super(messages[kind]);
    this.code = 'SCHOOL_' + kind;
  }
}
function check(ok, kind = 'INVALID') {
  if (!ok) throw new SchoolError(kind);
}

async function getMeal(date, todayMeal) {
  check(validDate(date));
  check(typeof todayMeal === 'function', 'MEAL');
  const result = await todayMeal(date);
  check(result !== null, 'NOT_CONFIGURED');
  check(result?.date === date && Array.isArray(result.meals), 'MEAL');
  const meals = result.meals.map(({ kind, items, kcal }) => {
    check(typeof kind === 'string' && Array.isArray(items) && items.every(x => typeof x === 'string'), 'MEAL');
    return { kind, items: [...items], kcal: typeof kcal === 'string' ? kcal : '' };
  });
  return { date, meals };
}

function target(store, id) {
  check(typeof id === 'string' && /^(homeroom|subject)\|\d{4}-\d\d-\d\d\|([1-9]|1[0-2])$/.test(id));
  const [mode, date, period] = id.split('|');
  check(validDate(date) && ![0, 6].includes(new Date(date).getUTCDay()));
  check(mode === lessons.lessonMode(store.settings.profile));
  const { term, changes } = store.lessons;
  const rows = lessons.lessonsOn(date, store.lessons[mode], term, { changes, mode });
  return rows.find(row => row.period === Number(period))?.cell || '';
}

// Only the host knows which persistent document a capability refers to.
async function resolveMaterial(token, resolveFile) {
  check(typeof token === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(token) &&
    typeof resolveFile === 'function', 'FILE');
  const file = await resolveFile(token);
  check(typeof file === 'string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file) &&
    !/[\0-\x1f:]/.test(file.slice(path.parse(file).root.length)) && path.resolve(file) === file &&
    /\.(?:hwp|hwpx|pdf|txt|md|csv|jpg|jpeg|png|gif|webp|docx|xlsx|pptx|odt|ods|odp)$/i.test(file), 'FILE');
  const stat = await fs.lstat(file);
  check(stat.isFile() && stat.nlink === 1 && !path.relative(file, await fs.realpath(file)), 'FILE');
  return file;
}

async function applySchoolAction(store, action, { todayMeal, resolveFile } = {}) {
  check(action && typeof action === 'object' && !Array.isArray(action));
  const a = { ...action };
  check(typeof a.op === 'string' && Object.hasOwn(fields, a.op) &&
    Object.keys(a).every(key => key === 'op' || fields[a.op].includes(key)));
  const id = a.lesson_id;
  try {
    if (a.op === 'get_meal') return await getMeal(a.date, todayMeal);
    let file, expected;
    if (a.op === 'replace_lesson_file') {
      check(target(store, id), 'NOT_FOUND');
      check(Number.isInteger(a.index) && a.index >= 0 && a.index < 30 && typeof a.expected_name === 'string');
      expected = store.lessonRecord(id).files[a.index];
      check(expected && expected.name === a.expected_name, 'CHANGED');
      file = await resolveMaterial(a.file_id, resolveFile);
    }

    // Drain already queued GUI edits before comparing expected values. Enqueue
    // the selected public write immediately, with no intervening async work.
    let pending;
    do { pending = store.queue; await pending; } while (pending !== store.queue);
    const cell = target(store, id);
    if (a.op === 'change_lesson' || a.op === 'restore_lesson') {
      if (Object.hasOwn(a, 'expected_cell')) check(a.expected_cell === cell, 'CHANGED');
      const value = a.op === 'restore_lesson' ? null : a.cell;
      if (a.op === 'change_lesson') {
        check(typeof value === 'string' && value === lessons.cleanChanges({ [id]: value })[id]);
      }
      // '' cancels only this occurrence. null removes just its override.
      await store.setLessonPlan({ changes: { [id]: value } });
      return { lesson_id: id, cell: target(store, id), overridden: Object.hasOwn(store.lessons.changes, id) };
    }

    check(cell, 'NOT_FOUND');
    const record = store.lessonRecord(id);
    if (a.op === 'replace_lesson_memo') {
      check(typeof a.memo === 'string' && a.memo.length <= 4000 && !a.memo.includes('\0'));
      if (Object.hasOwn(a, 'expected_memo')) check(a.expected_memo === record.memo, 'CHANGED');
      await store.setLessonRecord(id, { memo: a.memo });
      return { lesson_id: id, saved: true, cleared: !a.memo };
    }
    check(a.op === 'replace_lesson_file' && record.files[a.index] === expected, 'CHANGED');
    await store.relinkLessonFile(id, a.index, expected.path, file);
    return { lesson_id: id, index: a.index, name: path.basename(file), saved: true };
  } catch (error) {
    if (error instanceof SchoolError) throw error;
    // Filesystem, resolver and NEIS errors can contain paths, URLs or credentials.
    throw new SchoolError(a.op === 'get_meal' ? 'MEAL' : a.op === 'replace_lesson_file' ? 'FILE' : 'SAVE');
  }
}

module.exports = { applySchoolAction };
