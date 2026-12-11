'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { CalendarStore } = require('../store');
const { openProjectHandoff, openProjectBatchHandoff, listWorkProjects, findAntigravity } = require('../project-handoff');

async function fixture(t) {
  const qa = path.join(__dirname, '..', '.qa');
  await fs.mkdir(qa, { recursive: true });
  const parent = await fs.realpath(qa);
  const root = await fs.mkdtemp(path.join(parent, 'project-handoff-'));
  t.after(async () => {
    if (await fs.realpath(root) === root && path.dirname(root) === parent) await fs.rm(root, { recursive: true, force: true });
  });
  const projectDir = path.join(root, '가상 업무 + 검토 & 자료 #2');
  const inboxDir = path.join(root, 'inbox');
  const noteId = '0_202611100000000001_0';
  const notes = path.join(inboxDir, 'notes');
  const files = path.join(inboxDir, 'files', noteId);
  await Promise.all([fs.mkdir(projectDir), fs.mkdir(notes, { recursive: true }), fs.mkdir(files, { recursive: true })]);
  const saved = ['선택한 양식 & 자료.txt', '개인 메모.txt'].map(name => ({ name, path: path.join(files, name) }));
  await Promise.all(saved.map(item => fs.writeFile(item.path, item.name)));
  const missing = { name: '사라진 문서.txt', path: path.join(files, '사라진 문서.txt') };
  const note = { id: noteId, title: '가상 쪽지', sender: '가상 발신자', datetime: '2026-11-10 08:00', verified: true, body: '가상 요청 원문', saved: [...saved, missing] };
  await fs.writeFile(path.join(notes, noteId + '.json'), JSON.stringify(note));
  const store = new CalendarStore({ dataDir: path.join(root, 'data'), inboxDir, ruleSeed: path.join(__dirname, '..', 'rules-seed.md'), aiDefault: 'none' });
  await store.init();
  const [task] = (await store.refresh()).tasks;
  return { store, taskId: task.id, projectDir, selection: [{ index: 0, name: saved[0].name }], saved, missing };
}

test('프로젝트 채팅에 고른 첨부는 복사하고 그 밖의 저장 파일 위치를 알려 준다', async t => {
  const input = await fixture(t);
  let url;
  const codex = await openProjectHandoff({ ...input, agent: 'codex', openExternal: address => { url = new URL(address); } });
  assert.equal(url.protocol, 'codex:');
  assert.equal(url.host, 'threads');
  assert.equal(url.pathname, '/new');
  assert.equal(url.searchParams.get('path'), input.projectDir);
  assert.match(url.search, /%20%2B%20/);
  const relative = path.relative(input.projectDir, codex.card).split(path.sep).join('/');
  assert.match(url.searchParams.get('prompt'), /^# 가상 쪽지\n\n/);
  assert.ok(url.searchParams.get('prompt').includes(relative));
  assert.match(url.searchParams.get('prompt'), /목록에 적힌 위치에서 열어 주세요/);
  assert.match(url.searchParams.get('prompt'), /아직 맡긴 일이 없으면/);
  assert.ok(!url.search.includes(encodeURIComponent('가상 요청 원문')));
  const card = await fs.readFile(codex.card, 'utf8');
  assert.match(card, /가상 요청 원문/);
  assert.match(card, /저장된 첨부 위치/);
  assert.ok(card.includes(input.saved[1].path));
  assert.doesNotMatch(card, /사라진 문서/);
  assert.ok(!card.includes(input.saved[0].path));
  assert.ok(!url.searchParams.get('prompt').includes(input.saved[1].path));
  assert.deepEqual(await fs.readdir(path.join(codex.folder, '첨부')), [input.selection[0].name]);

  let invocation;
  const claude = await openProjectHandoff({ ...input, selection: [], agent: 'claude', openClaude: (cwd, prompt, _executable, title) => { invocation = { cwd, prompt, title }; } });
  const noCopies = await fs.readFile(claude.card, 'utf8');
  assert.ok(input.saved.every(item => noCopies.includes(item.path)));
  assert.doesNotMatch(noCopies, /사라진 문서/);
  assert.deepEqual(await fs.readdir(claude.folder), ['업무.md']);
  assert.equal(invocation.cwd, input.projectDir);
  assert.equal(invocation.title, '가상 쪽지');
  assert.ok(invocation.prompt.includes(path.relative(input.projectDir, claude.card).split(path.sep).join('/')));
  assert.notEqual(codex.folder, claude.folder);
  assert.match(await fs.readFile(codex.card, 'utf8'), /가상 쪽지/);
});

test('첨부 변경·앱 실행 오류는 앞서 넘긴 작업을 남기고 이번 작업만 거둔다', async t => {
  const input = await fixture(t);
  const previous = await openProjectHandoff({ ...input, agent: 'codex', openExternal: () => {} });
  const bad = { ...input, selection: [{ index: 0, name: '변경 전.txt' }] };
  let calls = 0;
  const openExternal = () => { calls++; throw new Error('unregistered protocol'); };
  await assert.rejects(openProjectHandoff({ ...bad, agent: 'codex', openExternal }), /첨부가 바뀌었거나/);
  assert.equal(calls, 0);
  await assert.rejects(openProjectHandoff({ ...input, agent: 'codex', openExternal }), /Codex를 열지 못했습니다/);
  assert.equal(calls, 1);
  assert.deepEqual(await fs.readdir(path.dirname(previous.folder)), [path.basename(previous.folder)]);
});

test('앱에 등록된 프로젝트 이름과 실제 폴더를 연결하고 없는 경로·중복을 거른다', async t => {
  const { projectDir } = await fixture(t);
  const home = path.dirname(projectDir);
  const env = { CODEX_HOME: home, CLAUDE_CONFIG_DIR: home };
  const missing = path.join(home, 'moved');
  const write = (name, json) => fs.writeFile(path.join(home, name), JSON.stringify(json));
  await write('.codex-global-state.json', { 'local-projects': { one: { name: '학교 업무', rootPaths: [projectDir, missing, projectDir] } },
    'project-order': ['one'], 'electron-saved-workspace-roots': [home] });
  await write('.claude.json', { projects: { [missing]: {}, [projectDir]: {} } });
  assert.deepEqual(await listWorkProjects('codex', env, home), [{ name: '학교 업무', folder: projectDir }]);
  const byFolder = [{ name: path.basename(projectDir), folder: projectDir }];
  assert.deepEqual(await listWorkProjects('claude', env, home), byFolder);
  await write('.codex-global-state.json', { 'electron-saved-workspace-roots': [projectDir, projectDir] });
  assert.deepEqual(await listWorkProjects('codex', env, home), byFolder);
  assert.deepEqual(await listWorkProjects('antigravity', env, home), []);
});

test('Google CLI는 고른 폴더에서 쪽지 제목과 사본 위치를 전달하며 원문과 요청은 업무 파일에 둔다', async t => {
  const input = await fixture(t);
  const root = path.dirname(input.projectDir);
  const env = { LOCALAPPDATA: root, PATH: '' };
  assert.equal(findAntigravity(env), null);
  const bin = path.join(root, 'agy', 'bin');
  await fs.mkdir(bin, { recursive: true });
  const executable = path.join(bin, 'agy.exe');
  await fs.writeFile(executable, '');
  assert.equal(findAntigravity(env), executable);

  let invocation;
  const instruction = '가상 쪽지의 초안 "예시"를 써 주세요.';
  const sent = await openProjectHandoff({ ...input, agent: 'antigravity', instruction,
    openAntigravity: (cwd, prompt) => { invocation = { cwd, prompt }; } });
  assert.equal(invocation.cwd, input.projectDir);
  assert.match(invocation.prompt, /^# 가상 쪽지\n\n/);
  assert.ok(invocation.prompt.includes(path.relative(input.projectDir, sent.card).split(path.sep).join('/')));
  assert.ok(!invocation.prompt.includes(instruction));
  assert.doesNotMatch(invocation.prompt, /가상 요청 원문/);
  assert.ok((await fs.readFile(sent.card, 'utf8')).includes(instruction));
});

test('입력한 지시와 줄바꿈이 작업 사본에 남고 Claude 실행 인자에는 사본 위치만 들어간다', async t => {
  const input = await fixture(t);
  const instruction = '첨부 양식으로 "준비물"을 정리해 줘.\n4학년 담임만 참가해.';
  let draft;
  const first = await openProjectHandoff({ ...input, instruction, agent: 'codex', openExternal: url => { draft = new URL(url); } });
  assert.ok(draft.searchParams.get('prompt').includes(instruction));
  assert.match(draft.searchParams.get('prompt'), /아래 요청을 진행해 주세요/);
  assert.doesNotMatch(draft.searchParams.get('prompt'), /아직 맡긴 일이 없으면|사용자가 요청한 작업/);
  assert.ok((await fs.readFile(first.card, 'utf8')).includes(instruction));
  let prompt;
  const second = await openProjectHandoff({ ...input, instruction, agent: 'claude', openClaude: (_, text) => { prompt = text; } });
  assert.ok((await fs.readFile(second.card, 'utf8')).includes(instruction));
  assert.ok(prompt.includes(path.relative(input.projectDir, second.card).split(path.sep).join('/')));
  assert.ok(!prompt.includes(instruction));
  assert.match(prompt, /같은 파일의 ‘사용자가 요청한 작업’을 진행해 주세요/);
  assert.doesNotMatch(prompt, /아직 맡긴 일이 없으면/);
});

async function batchFixture(t) {
  const qa = path.join(__dirname, '..', '.qa');
  await fs.mkdir(qa, { recursive: true });
  const parent = await fs.realpath(qa);
  const root = await fs.mkdtemp(path.join(parent, 'project-batch-'));
  t.after(async () => {
    if (await fs.realpath(root) === root && path.dirname(root) === parent) await fs.rm(root, { recursive: true, force: true });
  });
  const projectDir = path.join(root, '가상 프로젝트');
  const inboxDir = path.join(root, 'inbox');
  await Promise.all([fs.mkdir(projectDir), fs.mkdir(path.join(inboxDir, 'notes'), { recursive: true })]);
  const notes = [
    { id: '0_202611100000000001_0', title: '가상 연수 안내', body: '가상 연수 원문 | 표 기호', verified: true, files: ['안내.hwpx'] },
    { id: '0_202611100000000002_0', title: '가상 설문 안내', body: '가상 설문 원문', verified: true, files: ['안내.hwpx', '명단.xlsx'] },
    { id: '0_202611100000000003_0', title: '확인 전 쪽지', body: '확인 전 원문', verified: false, files: [] }
  ];
  for (const [index, note] of notes.entries()) {
    const files = path.join(inboxDir, 'files', note.id);
    await fs.mkdir(files, { recursive: true });
    const saved = [];
    for (const name of note.files) {
      await fs.writeFile(path.join(files, name), note.title + name);
      saved.push({ name, path: path.join(files, name) });
    }
    await fs.writeFile(path.join(inboxDir, 'notes', note.id + '.json'), JSON.stringify({
      id: note.id, title: note.title, sender: '가상 발신자', datetime: `2026-11-10 0${index + 8}:00`, verified: note.verified, body: note.body, saved
    }));
  }
  const store = new CalendarStore({ dataDir: path.join(root, 'data'), inboxDir, ruleSeed: path.join(__dirname, '..', 'rules-seed.md'), aiDefault: 'none' });
  await store.init();
  const tasks = (await store.refresh()).tasks;
  const byTitle = title => tasks.find(task => task.title === title || task.noteId && notes.find(note => note.id === task.noteId)?.title === title);
  return { store, projectDir, ids: notes.map(note => byTitle(note.title).id) };
}

test('여러 쪽지를 한 폴더로 묶고 첨부 이름 앞에 쪽지 번호를 붙이며 확인 전 쪽지는 뺀다', async t => {
  const { store, projectDir, ids } = await batchFixture(t);
  let url;
  const result = await openProjectBatchHandoff({ store, taskIds: [ids[0], ids[0], ids[1], ids[2]], projectDir, agent: 'codex', openExternal: address => { url = new URL(address); } });
  assert.equal(result.count, 2);
  assert.equal(result.skipped.length, 1);
  assert.match(path.basename(result.folder), /^묶음-/);
  assert.deepEqual((await fs.readdir(path.join(result.folder, '첨부'))).sort(), ['1-안내.hwpx', '2-명단.xlsx', '2-안내.hwpx']);
  const card = await fs.readFile(result.card, 'utf8');
  assert.match(card, /# 묶어 보낸 쪽지 2개/);
  assert.match(card, /\| 1 \| 가상 연수 안내 \| 가상 발신자 \|/);
  assert.match(card, /가상 연수 원문 \| 표 기호/);
  assert.match(card, /첨부\/2-명단\.xlsx/);
  assert.doesNotMatch(card, /확인 전 원문/);
  const prompt = url.searchParams.get('prompt');
  assert.match(prompt, /^# 가상 연수 안내 · 가상 설문 안내\n\n/);
  assert.ok(prompt.includes(path.relative(projectDir, result.card).split(path.sep).join('/')));
  assert.match(prompt, /쪽지 2개/);
  assert.match(prompt, /할 일과 기한을 표로 정리/);
  assert.ok(!prompt.includes('가상 연수 원문'));

  let invocation, title;
  const instruction = '두 쪽지 준비물을 "한 표"로.';
  const claude = await openProjectBatchHandoff({ store, taskIds: [ids[1]], projectDir, agent: 'claude', instruction, openClaude: (_cwd, text, _executable, topic) => { invocation = text; title = topic; } });
  assert.ok((await fs.readFile(claude.card, 'utf8')).includes(instruction));
  assert.ok(!invocation.includes(instruction));
  assert.equal(title, '가상 설문 안내');
});

test('묶어 보내기는 확인된 쪽지가 없거나 20개를 넘으면 폴더를 남기지 않는다', async t => {
  const { store, projectDir, ids } = await batchFixture(t);
  await assert.rejects(openProjectBatchHandoff({ store, taskIds: [ids[2]], projectDir, agent: 'codex', openExternal: () => {} }), /원문이 확인된 쪽지가 없어/);
  await assert.rejects(openProjectBatchHandoff({ store, taskIds: Array(21).fill(ids[0]), projectDir, agent: 'codex', openExternal: () => {} }), /20개까지/);
  assert.deepEqual(await fs.readdir(path.join(projectDir, '캘린더 쪽지')), []);
});
