'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { CalendarStore } = require('../store');

async function fixture(t) {
  const qa = path.resolve(__dirname, '../.qa');
  await fs.mkdir(qa, { recursive: true });
  const root = await fs.mkdtemp(path.join(await fs.realpath(qa), 'periodic-refresh-'));
  t.after(async () => {
    assert.equal(await fs.realpath(root), root);
    assert.equal(path.dirname(root), await fs.realpath(qa));
    await fs.rm(root, { recursive: true });
  });
  const inboxDir = path.join(root, 'inbox');
  const notes = path.join(inboxDir, 'notes');
  await fs.mkdir(notes, { recursive: true });
  const store = new CalendarStore({ inboxDir, dataDir: path.join(root, 'data') });
  await store.init();
  return { store, notes };
}

const data = (id, more = {}) => ({ id, title: 'Test', body: 'initial body', verified: true, ...more });
const tick = store => store.refresh({ periodic: true });
const write = (file, data) => fs.writeFile(file, JSON.stringify(data));

test('periodic notes detect addition, same-size edits, invalid files, deletion and restoration', async t => {
  const { store, notes } = await fixture(t);
  const one = path.join(notes, 'one.json');
  await write(one, data('one'));
  await store.refresh();
  const id = store.tasks[0].id;
  const revision = store.searchRevision;
  assert.equal(await tick(store), false);
  assert.equal(store.searchRevision, revision);

  // Changing content in place while restoring mtime still changes ctime.
  const original = await fs.stat(one);
  await write(one, data('one', { body: 'updated body' }));
  await fs.utimes(one, original.atime, original.mtime);
  assert.equal(await tick(store), true);
  assert.equal((await store.detail(id)).note.body, 'updated body');

  const two = path.join(notes, 'two.json');
  await write(two, data('two', { verified: false, placeholder: true }));
  assert.equal(await tick(store), true);
  const placeholder = store.tasks.find(task => task.noteId === 'two');
  assert.equal(placeholder.awaitingNoteBody, true);
  await write(two, data('two'));
  assert.equal(await tick(store), true);
  assert.equal(store.getTask(placeholder.id).awaitingNoteBody, undefined);
  assert.equal(await tick(store), false);
  assert.equal(store.tasks.length, 2);

  await fs.writeFile(one, '{');
  assert.equal(await tick(store), true);
  assert.deepEqual(store.inbox, { status: 'ready', pending: 1 });
  assert.equal(await tick(store), false);
  await write(one, data('one'));
  assert.equal(await tick(store), true);
  await fs.unlink(one);
  assert.equal(await tick(store), true);
  assert.equal(store.notes.has('one'), false);
  await write(one, data('one'));
  assert.equal(await tick(store), true);
  assert.equal(store.tasks.length, 2);
  assert.equal(store.getTask(id).noteId, 'one');

  await fs.rename(notes, notes + '-away');
  assert.equal(await tick(store), true);
  assert.equal(store.inbox.status, 'unavailable');
  assert.equal(await tick(store), false);
  await fs.rename(notes + '-away', notes);
  assert.equal(await tick(store), true);
  assert.equal(await tick(store), false);
});

test('manual refresh re-reads the body, and restores bypass the cache', async t => {
  const { store, notes } = await fixture(t);
  const file = path.join(notes, 'one.json');
  await write(file, data('one'));
  await tick(store);
  const id = store.tasks[0].id;
  const cached = store.noteFiles.get('one');
  // Model a stale parsed entry with a matching timestamp.
  cached.note = { ...cached.note, body: 'cached' };
  await tick(store);
  assert.equal((await store.detail(id)).note.body, 'cached');
  assert.equal((await store.refresh()).tasks.length, 1);
  assert.equal((await store.detail(id)).note.body, 'initial body');

  const { buffer } = await store.createBackup();
  await write(file, data('one', { body: 'modified after backup' }));
  await tick(store);
  const restored = await store.restoreBackup(buffer);
  if (restored?.confirm) await store.restoreBackup(buffer, restored.confirm);
  await tick(store);
  assert.equal(store.tasks.length, 1);
  assert.equal((await store.detail(id)).note.body, 'initial body');
});

test('main coalesces overlapping ticks, keeps manual options, and publishes chat/error changes', async () => {
  // Execute the production refresh coordinator with isolated main-process dependencies.
  const main = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8');
  const code = main.slice(main.indexOf('let refreshRun;'), main.indexOf('// 쪽지 가져오기(2단계)'));
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const calls = [], publishes = [];
  let chat = 'quiet', aiRuns = 0, date = 'one';
  const store = {
    tasks: [], chatBatches: new Map(),
    async refresh(options) {
      calls.push(options);
      if (calls.length === 1) await blocked;
      return false;
    },
    async refreshChat() {
      if (chat === 'new') this.chatBatches = new Map();
      if (chat === 'error') throw Error('unreadable');
    }
  };
  const refresh = vm.runInNewContext(code + '\nrefresh', {
    store, messenger: { supportsChats: true }, closing: false, chatRefreshFailed: false,
    publish: periodic => publishes.push(periodic), snapshot: () => 'manual snapshot',
    autoRefine: () => aiRuns++, Date: class { toDateString() { return date; } }
  });
  const first = refresh(undefined, true);
  assert.equal(refresh(undefined, true), first);
  const options = { classifyFrom: 100 };
  const manual = refresh(options);
  assert.equal(refresh(undefined, true), manual);
  release();
  await first;
  assert.equal(await manual, 'manual snapshot');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].periodic, true);
  assert.equal(calls[1], options);
  assert.deepEqual(publishes, [false]);
  chat = 'new';
  await refresh(undefined, true);
  chat = 'error';
  await refresh(undefined, true);
  await refresh(undefined, true);
  chat = 'quiet';
  await refresh(undefined, true);
  date = 'two';
  await refresh(undefined, true);
  assert.deepEqual(publishes, [false, true, true, true, true]);
  assert.equal(aiRuns, 7);
});

test('periodic renderer sync redraws inbox data without re-rendering settings or an active task editor', async () => {
  const renderer = await fs.readFile(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const code = renderer.slice(renderer.indexOf('function sync('), renderer.indexOf('// 설정 "브리티에서 가져오기"'));
  const state = { snapshot: { searchRevision: 1 }, editingDetails: true };
  const calls = [];
  const sync = vm.runInNewContext(code + '\nsync', {
    state, search: {}, redraw: () => calls.push('redraw'),
    renderChatCollection: () => calls.push('chat'),
    refreshDetail: () => calls.push('detail'), loadMeal: () => calls.push('meal')
  });
  const snapshot = { tasks: [], searchRevision: 1, chatRefreshFailed: true };
  sync(snapshot, true);
  assert.deepEqual(calls, ['chat', 'redraw', 'meal']);
  state.editingDetails = false;
  sync(snapshot, true);
  assert.deepEqual(calls.slice(3), ['redraw', 'detail', 'meal']);
});

test('a background detail response arriving after editing starts leaves the editor alone', async () => {
  const renderer = await fs.readFile(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const start = renderer.indexOf('async function refreshDetail(');
  const code = renderer.slice(start, renderer.indexOf('let lastFocus;', start));
  let finish;
  const reply = new Promise(resolve => { finish = resolve; });
  const state = { selected: 'task', detailToken: 0 };
  const refreshDetail = vm.runInNewContext(code + '\nrefreshDetail', {
    state, api: { detail: () => reply },
    renderDetail: () => assert.fail('overwrote active editor')
  });
  const pending = refreshDetail(false, true);
  state.editingDetails = true;
  finish({ task: { id: 'task' } });
  await pending;
});
