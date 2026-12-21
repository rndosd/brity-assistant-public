'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { CalendarError } = require('./store');
const model = require('./renderer/task-model');

const fields = new Map([
  ['edit', ['title', 'dates', 'type', 'reply']],
  ['memo', ['mode', 'text']],
  ['flags', ['importance', 'pinned']],
  ['repeat', ['every']],
  ['done', ['index', 'done']],
  ['result', ['path']],
  // Reserved to the app's own send verifier. Never expose this as an MCP input.
  ['reply_sent', ['index', 'receipt']]
]);
const documents = /\.(?:hwpx?|docx|xlsx|pptx|pdf|txt|csv|md|od[stp]|jpe?g|png|gif|webp)$/i;
const check = (ok, message = '업무 변경 내용을 확인해 주세요.') => {
  if (!ok) throw new CalendarError(message);
};
const cleanPart = name => name && !/[<>:"/\\|?*\x00-\x1f]|[ .]$/.test(name) &&
  !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);

async function resultPath(store, id, file) {
  const message = '이 업무의 작업 폴더나 설정에서 선택한 프로젝트 폴더에 있는 결과 파일만 연결할 수 있습니다.';
  check(typeof file === 'string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file) &&
    !file.split(/[\\/]/).includes('..') && documents.test(file), message);
  const target = path.resolve(file);
  const taskRoot = id && path.join(store.dataDir, 'tasks', id);
  const roots = [taskRoot, store.settings.workProjectFolder];
  for (const root of roots) {
    if (!root || !path.isAbsolute(root) || path.resolve(root) === path.parse(root).root) continue;
    const relative = path.relative(root, target);
    const parts = relative.split(path.sep);
    if (path.isAbsolute(relative) || !parts.every(cleanPart)) continue;
    try {
      const base = root === taskRoot ? store.dataDir : root;
      let here = path.resolve(base);
      check((await fs.lstat(here)).isDirectory(), message);
      const realBase = await fs.realpath(here);
      const chain = path.relative(here, target).split(path.sep);
      for (const [i, part] of chain.entries()) {
        here = path.join(here, part);
        const stat = await fs.lstat(here);
        check(i === chain.length - 1 ? stat.isFile() && stat.nlink === 1 : stat.isDirectory(), message);
      }
      const real = await fs.realpath(target);
      check(path.relative(realBase, real) === chain.join(path.sep), message);
      return real;
    } catch {
      throw new CalendarError(message);
    }
  }
  throw new CalendarError(message);
}

function editFields(task, action) {
  const { title, dates, type, reply } = action;
  check(title === undefined || typeof title === 'string');
  check(type === undefined || model.TYPES.includes(type));
  check(reply === undefined || typeof reply === 'boolean');
  if (dates === undefined) return { title, type, reply };
  check(Array.isArray(dates) && dates.length <= model.MAX_DATES && type !== '없음');
  // Editing a deadline must not silently close or reopen another checkbox.
  const entries = dates.map((entry, index) => {
    check(entry && typeof entry === 'object' && !Array.isArray(entry));
    const { date, kind, label, time, end, received } = entry;
    check(label === undefined || (typeof label === 'string' && label.length <= model.LABEL_MAX));
    check(time === undefined || (typeof time === 'string' && time.length <= model.TIME_MAX));
    const old = task.dates.find(d => d.date === date && d.label === label && d.kind === kind) ||
      (task.dates.length === dates.length ? task.dates[index] : undefined);
    return { date, kind, label, time, end, received: received === true, done: old?.done === true };
  });
  try {
    check(model.normalizeDates(entries, title ?? task.title, true).length === entries.length);
  } catch {
    throw new CalendarError('날짜, 일정 종류와 중복된 항목을 확인해 주세요.');
  }
  return { title, type, reply, dates: entries };
}

function receiptRecord(task, action) {
  const r = action.receipt;
  const message = '이 쪽지에 보낸 답장을 확인할 수 없습니다.';
  check(task.noteId && r?.verified === true && r.noteId === task.noteId &&
    typeof r.sentId === 'string' && r.sentId.trim() && r.sentId.length <= 256 && r.sentId !== r.noteId &&
    typeof r.sentAt === 'string' && Number.isFinite(Date.parse(r.sentAt)), message);
  // Persist only the deduplication key and time. No body, recipient or attachment.
  const key = createHash('sha256').update(r.sentId.trim()).digest('hex');
  return { key, index: action.index, sentAt: new Date(r.sentAt).toISOString() };
}

function replyChanges(task, record) {
  const { index } = record;
  const entry = index === null ? null : task.dates[index];
  check(model.boxes(task).some(box => box.index === index), '회신할 항목을 찾지 못했습니다.');
  const label = entry?.label || task.title;
  check(/회신|답장/.test(label) && !/기안|결재|상신/.test(label),
    '회신과 별도 업무가 섞여 있어 자동으로 완료하지 않았습니다.');
  return {
    reply: true, replied: true, autoPending: false,
    replyReceipts: [...(task.replyReceipts || []), record],
    ...(index === null ? { done: true } : {
      dates: task.dates.map((d, i) => i === index ? { ...d, done: true } : d)
    })
  };
}

function memoUpdate(task, action) {
  check(typeof action.text === 'string' && ['append', 'replace'].includes(action.mode));
  const text = action.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f]/g, '').trimEnd();
  const old = task.memo || '';
  if (action.mode === 'replace') return text;
  check(text.trim().length > 0, '추가할 메모를 입력해 주세요.');
  if (old === text || old.endsWith('\n' + text)) return old;
  return old ? old + '\n' + text : text;
}

async function applyTaskAction(store, taskId, revision, action) {
  check(Number.isSafeInteger(revision) && revision >= 0, '업무 버전을 다시 확인해 주세요.');
  const allowed = fields.get(action?.op);
  check(allowed && Object.keys(action).every(k => k === 'op' || allowed.includes(k)) &&
    allowed.some(k => action[k] !== undefined));
  const a = structuredClone(action);
  // Single commits run inside the store queue. Methods that queue themselves
  // are invoked only after leaving it, with a second revision check on commit.
  const plan = await store.serialize(async () => {
    const task = store.getTask(taskId);
    check(!task.candidate && !task.chatSource, '쪽지 업무나 직접 등록한 업무만 수정할 수 있습니다.');
    const unchanged = () => ({ value: store.taskView(task) });
    const save = async changes => ({ value: await store.replace(task, { ...changes, revision: revision + 1 }) });
    let record;
    if (a.op === 'reply_sent') {
      record = receiptRecord(task, a);
      const existing = store.tasks.find(t => t.replyReceipts?.some(r => r.key === record.key));
      if (existing) {
        check(existing.id === task.id && existing.replyReceipts.some(r => r.key === record.key && r.index === record.index),
          '이미 다른 항목에 반영한 답장입니다.');
        return unchanged();
      }
    }
    check(task.revision === revision, '업무가 바뀌었습니다. 다시 읽어 주세요.');
    switch (a.op) {
      case 'edit':
        return { edit: editFields(task, a) };
      case 'repeat':
        check(a.every === 'none' || model.REPEAT_EVERY.includes(a.every));
        return { repeat: a.every };
      case 'memo': {
        const memo = memoUpdate(task, a);
        check(memo.length <= 4000, '메모는 4000자까지 적을 수 있습니다.');
        if (memo === (task.memo || '')) return unchanged();
        return save({ memo, ...(task.repeat && { repeat: { ...task.repeat, edited: true } }) });
      }
      case 'flags': {
        const changes = {};
        if (a.importance !== undefined) {
          check([0, 1, 2].includes(a.importance));
          if (model.priorityLevel(task) !== a.importance) {
            changes.importance = a.importance;
            changes.important = a.importance > 0;
          }
        }
        if (a.pinned !== undefined) {
          check(typeof a.pinned === 'boolean' && (!a.pinned || task.type === '할 일'));
          if (!!task.pinned !== a.pinned) changes.pinned = a.pinned;
        }
        return Object.keys(changes).length ? save(changes) : unchanged();
      }
      case 'done': {
        check(typeof a.done === 'boolean');
        const boxes = model.boxes(task).filter(b => a.index === 'all' || b.index === a.index);
        check(boxes.length > 0, '완료할 항목을 확인해 주세요.');
        return boxes.every(b => b.done === a.done) ? unchanged() : { done: a.done };
      }
      case 'reply_sent':
        check(store.notes.get(task.noteId)?.verified === true && store.inbox.status === 'ready',
          '쪽지 원문이 확인되지 않아 자동으로 완료하지 않았습니다.');
        return save(replyChanges(task, record));
      case 'result': {
        const file = await resultPath(store, task.id, a.path);
        const results = task.resultFiles || [];
        if (results.some(r => path.relative(r.path, file) === '')) return unchanged();
        const item = { path: file, name: path.basename(file), at: new Date().toISOString() };
        return save({ resultFiles: [...results, item], ...(task.repeat && { repeat: { ...task.repeat, edited: true } }) });
      }
    }
  });
  if (plan.edit) return store.update(taskId, { ...plan.edit, revision });
  if (plan.repeat) return store.setRepeat(taskId, plan.repeat, revision);
  if (plan.done !== undefined) return store.setDone(taskId, plan.done, a.index, revision);
  return plan.value;
}

module.exports = { applyTaskAction, resultPath, validResultName: name => cleanPart(name) && documents.test(name) };
