'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ChatConnection, managedOptions } = require('../chat-connection');
const { createChatCalendar } = require('../chat-mcp');
const { startLive } = require('../chat-live');
const { CalendarStore } = require('../store');

async function fixture(t, edition = 'brity') {
  const tmp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(tmp,'calendar managed-'));
  const dataDir = path.join(root,'data'), inboxDir = path.join(root,'받은 쪽지');
  const dir = path.join(inboxDir, 'notes');
  const registrations = new Map(), calls = [], instances = [];
  t.after(async () => {
    for (const instance of instances) instance.close();
    if (await fs.realpath(root) === root && path.dirname(root) === tmp) await fs.rm(root,{ recursive:true, force:true });
  });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir,'mock.json'),JSON.stringify({
    id:'mock', title:'교구 조사', verified:true, body:'가상 자료', sender:'교무부', datetime:'2026-12-18 11:00', saved:[]
  }));
  const store = new CalendarStore({ dataDir, inboxDir });
  await store.init();
  await store.refresh();
  const run = async (file, args) => {
    calls.push([file,...args]);
    const [, op, name] = args;
    const key = file + ':' + name;
    const entry = registrations.get(key);
    const ok = stdout => ({code:0,stdout});
    if (op === 'get') {
      if (!entry) return {code:1,stdout:'',stderr:'not found'};
      return ok(file === 'codex.exe' ? JSON.stringify({transport:entry}) :
        'Scope: User config\nCommand: ' + entry.command + '\nArgs: ' + entry.args.join(' '));
    }
    if (op === 'add') {
      const [command,...params] = args.slice(args.indexOf('--') + 1);
      registrations.set(key,{ command, args:params });
    } else if (op === 'add-json') {
      registrations.set(file + ':' + args.at(-2),JSON.parse(args.at(-1)));
    } else if (op === 'remove') registrations.delete(key);
    else throw new Error('Unexpected CLI action');
    return ok('');
  };
  const launches = [];
  const make = (options = {}) => {
    const connection = new ChatConnection({
      folder:path.join(root,'clients'), edition, store, run,
      command:path.join(root,'runtime','electron.exe'),
      executables:() => ({codex:'codex.exe',claude:'claude.exe'}),
      protect:hash => 'protected/' + hash, unprotect:proof => proof.slice('protected/'.length),
      start:async access => {
        launches.push(access.allowSend);
        return startLive({store,edition,...access,sendReply:async () => { throw new Error('Unexpected send'); }});
      }, ...options
    });
    instances.push(connection);
    return connection;
  };
  return { make, store, calls, launches, registrations };
}

test('설치 직후에는 공유 연결을 유지하며 선택한 앱만 검색 도구를 등록한다', async t => {
  const { make, registrations, calls, launches } = await fixture(t);
  registrations.set('codex.exe:brity_calendar', {command:'share.exe',args:[]});
  const connection = make();
  await connection.restore();
  assert.deepEqual(connection.status(), {codex:'off',claude:'off'});
  assert.deepEqual(calls, []);
  await connection.apply('codex','read');
  assert.deepEqual(connection.status(),{codex:'read',claude:'off'});
  assert.deepEqual(launches, []);
  assert.equal(registrations.size,2);
  const codex = registrations.get('codex.exe:brity_calendar_search');
  assert.match(codex.command,/electron\.exe$/);
  assert.match(codex.args[0],/chat-mcp\.js$/);
  assert.equal(codex.args[1],'--managed');
  assert.ok(calls.some(call => call.includes('ELECTRON_RUN_AS_NODE=1')));
  assert.doesNotMatch(JSON.stringify(calls),/[a-f0-9]{64}/);
  const config = await managedOptions(codex.args[2]);
  assert.equal(config.live,null);
  const call = createChatCalendar(config);
  t.after(call.close);
  assert.equal((await call('search_calendar_notes',{query:'교구'})).results.length,1);
  await assert.rejects(call('update_calendar_task',{op:'memo'}));
  const result = await connection.apply('codex','off');
  assert.equal(result.removed,true);
  assert.deepEqual([...registrations.keys()],['codex.exe:brity_calendar']);
  await assert.rejects(call('search_calendar_notes',{query:'교구'}),/권한/);
});

test('브리티 편집과 직접 발송은 별도 선택이며 권한 변경·해제 뒤 기존 연결은 무효다', async t => {
  const { make, store, registrations, launches, calls } = await fixture(t);
  const connection = make();
  await assert.rejects(connection.apply('claude','read',true));
  await connection.apply('claude','edit');
  const entry = registrations.get('claude.exe:brity_calendar_search');
  assert.equal(entry.env.ELECTRON_RUN_AS_NODE,'1');
  const opts = await managedOptions(entry.args[2]);
  assert.equal(opts.allowSend,false);
  const call = createChatCalendar(opts);
  t.after(call.close);
  const { task_id } = (await call('search_calendar_tasks',{query:'교구'})).results[0];
  await call('update_calendar_task',{task_id,op:'memo',mode:'append',text:'준비'});
  assert.equal(store.tasks[0].memo,'준비');
  await assert.rejects(call('send_brity_message',{draft_id:'none',approved:true}));
  await connection.apply('claude','edit',true);
  assert.equal(await opts.authorize(),false);
  const enabled = await managedOptions(entry.args[2]);
  assert.equal(enabled.allowSend,true);
  assert.deepEqual(launches,[false,true]);
  assert.equal(calls.filter(call=>call[2]==='add-json').length,1);
  connection.executables = () => { throw new Error('CLI unavailable'); };
  await connection.apply('claude','read');
  assert.equal(await enabled.authorize(),false);
  assert.equal((await managedOptions(entry.args[2])).live,null);
  await connection.apply('claude','off');
  await assert.rejects(managedOptions(entry.args[2]));
});

test('GOE는 직접 발송을 거부하며 권한 복원은 CLI를 실행하지 않는다',async t => {
  const { make, calls } = await fixture(t,'goe');
  const connection = make();
  await assert.rejects(connection.apply('codex','edit',true));
  await assert.rejects(connection.apply('../other','read'));
  await connection.apply('codex','read');
  connection.close();
  const before = calls.length;
  const reopened = make();
  await reopened.restore();
  assert.equal(calls.length,before);
  assert.equal(reopened.status().codex,'read');
  const file = reopened.file('codex');
  const data = JSON.parse(await fs.readFile(file,'utf8'));
  data.info.level = 'edit';
  await fs.writeFile(file,JSON.stringify(data));
  const tampered = make();
  await tampered.restore();
  assert.equal(tampered.status().codex,'error');
});

test('다른 설치의 연결을 덮어쓰지 않고 CLI가 없어도 이전 검색 권한을 해제한다', async t => {
  const { make, registrations } = await fixture(t);
  const connection = make();
  const key = 'codex.exe:brity_calendar_search';
  const other = {command:'other.exe',args:[]};
  registrations.set(key, other);
  await assert.rejects(connection.apply('codex','read'));
  assert.equal(registrations.get(key),other);
  await assert.rejects(managedOptions(connection.file('codex')));
  registrations.delete(key);
  await connection.apply('codex','read');
  const session = await managedOptions(connection.file('codex'));
  connection.close();
  const noCli = make({executables:()=>({})});
  await noCli.restore();
  assert.equal((await noCli.apply('codex','off')).removed,false);
  assert.equal(await session.authorize(),false);
});
