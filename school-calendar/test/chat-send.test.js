'use strict';

// Exercise the real MCP and app protocol, but never invoke Brity or a real calendar.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { CalendarStore } = require('../store');
const { createChatCalendar, serve } = require('../chat-mcp');
const { startLive, connectLive } = require('../chat-live');

const preview = 'preview_brity_message';
const send = 'send_brity_message';
const self = { name: '나에게', org: '' };
const colleague = { name: '가상 교사', org: '예시학교' };
const note = () => ({ kind: 'note', subject: '가상 안내', body: '미리 본 내용입니다.', recipients: [self] });
const reply = task_id => ({ kind: 'reply', task_id, index: 0, body: '수량표를 회신합니다.' });
const verified = () => ({ status: 'verified', sentId: randomUUID(), sentAt: new Date().toISOString() });

async function setup(t, { edition = 'brity', allowSend = true, clock, response = verified } = {}) {
  const tmp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(tmp, 'chat-send-test-'));
  const inboxDir = path.join(root, 'inbox'), dataDir = path.join(root, 'calendar');
  const notes = path.join(inboxDir, 'notes');
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (path.dirname(root) === tmp && await fs.realpath(root) === root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  await fs.mkdir(notes, { recursive: true });
  const original = { id: 'sample', title: '조사 요청', sender: '가상 담당자', datetime: '2026-12-17 09:20',
    verified: true, body: '수량표 회신을 부탁드립니다.', saved: [] };
  await fs.writeFile(path.join(notes, 'sample.json'), JSON.stringify(original));
  const store = new CalendarStore({ inboxDir, dataDir });
  await store.init();
  await store.refresh();
  const id = store.tasks[0].id;
  await store.update(id, { type: '할 일', title: '조사 업무', reply: true, dates: [
    { kind: '까지', date: '2026-12-18', label: '수량표 회신' },
    { kind: '까지', date: '2026-12-21', label: '내부 기안' }
  ] });
  const inputs = [];
  const sendReply = async input => {
    inputs.push(input);
    return response(input);
  };
  const opts = { store, token: randomBytes(32).toString('hex'), edition, inboxDir, dataDir, allowSend, sendReply, clock };
  server = await startLive(opts);
  const live = connectLive(opts);
  const call = createChatCalendar({ ...opts, live });
  async function find(query = '조사 업무') {
    const { results } = await call('search_calendar_tasks', { query });
    assert.equal(results.length, 1);
    return results[0].task_id;
  }
  async function link(taskId, query, name, contents) {
    const folder = path.join(dataDir, 'tasks', taskId);
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, name);
    await fs.writeFile(file, contents);
    await call('update_calendar_task', { task_id: await find(query), op: 'result', path: file });
    return { path: file, size: Buffer.byteLength(contents), sha256: createHash('sha256').update(contents).digest('hex') };
  }
  const approve = draft_id => call(send, { draft_id, approved: true });
  const flags = (taskId = id) => store.getTask(taskId).dates.map(d => d.done === true);
  async function restart() {
    call.close();
    await new Promise(resolve=>server.close(resolve));
    const restored=new CalendarStore({inboxDir,dataDir});
    await restored.init();
    await restored.refresh();
    const next={...opts,store:restored,token:randomBytes(32).toString('hex')};
    server=await startLive(next);
    const fresh=createChatCalendar({...next,live:connectLive(next)});
    t.after(()=>fresh.close());
    return fresh;
  }
  return { store, id, opts, live, inputs, call, find, link, approve, flags, restart };
}

async function tools(options) {
  const messages = [];
  const request = JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/list' });
  await serve(options, Readable.from([request + '\n']), { write: s => messages.push(JSON.parse(s)) });
  return messages[0].result.tools.map(x => x.name);
}

test('읽기·편집 전용 및 GOE에는 직접 발송 도구를 열지 않는다', async t => {
  const { opts, live } = await setup(t);
  const enabled = await tools({ ...opts, live });
  assert.ok(enabled.includes(preview) && enabled.includes(send));
  const editOnly = { ...opts, live };
  delete editOnly.allowSend;
  const goe = await setup(t, { edition: 'goe' });
  for (const options of [opts, editOnly, { ...goe.opts, live: goe.live }]) {
    const names = await tools(options);
    assert.ok(!names.includes(preview) && !names.includes(send));
    await assert.rejects(createChatCalendar(options)(preview, note()));
  }
  assert.equal(goe.inputs.length, 0);
});

test('앱 자체에서 발송을 허용하지 않으면 도구 쪽에서만 요청해도 막는다', async t => {
  const { opts, live, inputs } = await setup(t, { allowSend: false });
  const call = createChatCalendar({ ...opts, live, allowSend: true });
  await assert.rejects(call(preview, note()));
  assert.equal(inputs.length, 0);
});

test('답장 원본과 추가 수신자, 선택한 두 업무의 결과만 확인한 뒤 회신 한 칸만 완료한다', async t => {
  const { call, find, link, approve, inputs, flags, store, id } = await setup(t);
  const other = await store.create({ title: '교구 목록', due: '2026-12-19' });
  await link(id, '조사 업무', '원안.txt', '보내지 않는 자료');
  const first = await link(id, '조사 업무', '수량표.xlsx', '가상 수량');
  const second = await link(other.id, '교구 목록', '항목.txt', '가상 항목');
  const task_id = await find();
  const request = { ...reply(task_id), recipients: [colleague],
    attachments: [{ task_id, file_index: 1 }, { task_id: await find('교구 목록'), file_index: 0 }] };
  const draft = await call(preview, request);
  assert.ok(draft.draft_id);
  assert.match(JSON.stringify(draft.recipients), /가상 담당자/);
  assert.match(JSON.stringify(draft.recipients), /가상 교사/);
  assert.deepEqual(draft.attachments.map(({ name, size }) => ({ name, size })), [
    { name: '수량표.xlsx', size: first.size }, { name: '항목.txt', size: second.size }
  ]);
  assert.ok(draft.attachments.every(x => !Object.hasOwn(x, 'path')));
  assert.equal(inputs.length, 0);
  assert.deepEqual(flags(), [false, false]);
  const sent = await approve(draft.draft_id);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.completed, true);
  assert.equal(inputs.length, 1);
  const input = inputs[0];
  assert.equal(input.autoSend, true);
  assert.equal(input.compose, false);
  assert.equal(input.note.id, 'sample');
  assert.deepEqual(input.recipients, [colleague]);
  assert.equal(input.body, request.body);
  assert.deepEqual(input.attachments.map(({ path, size, sha256 }) => ({ path, size, sha256 })), [first, second]);
  assert.deepEqual(flags(), [true, false]);
  assert.deepEqual(flags(other.id), [false]);
  await assert.rejects(approve(draft.draft_id));
  assert.equal(inputs.length, 1);
});

test('업무 없는 새 쪽지도 나에게 보낼 수 있고 동시 이중 승인은 한 번만 전달한다', async t => {
  const { call, inputs, approve, flags } = await setup(t);
  const { draft_id } = await call(preview, note());
  assert.equal(inputs.length, 0);
  const attempts = await Promise.allSettled([approve(draft_id), approve(draft_id)]);
  assert.equal(attempts.filter(r => r.status === 'rejected').length, 1);
  const sent = attempts.find(r => r.status === 'fulfilled').value;
  assert.equal(sent.status, 'sent');
  assert.equal(sent.completed, false);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].compose, true);
  assert.equal(inputs[0].autoSend, true);
  assert.equal(inputs[0].subject, note().subject);
  assert.equal(inputs[0].body, note().body);
  assert.deepEqual(inputs[0].recipients, [self]);
  assert.deepEqual(flags(), [false, false]);
});

test('새 쪽지에 지정한 발송 항목만 완료하고 같은 업무의 기안은 유지한다', async t => {
  const { call, find, approve, inputs, store, flags } = await setup(t);
  const task = await store.create({ title: '결과 발송', due: '2026-12-18',
    extraDates: [{ kind: '까지', date: '2026-12-21', label: '별도 기안' }] });
  const { draft_id } = await call(preview, { ...note(), recipients: [colleague], task_id: await find('결과 발송'), index: 0 });
  assert.deepEqual(flags(task.id), [false, false]);
  const sent = await approve(draft_id);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.completed, true);
  assert.deepEqual(inputs[0].recipients, [colleague]);
  assert.deepEqual(flags(task.id), [true, false]);
  assert.deepEqual(flags(), [false, false]);
});

test('미확인 발송은 완료하지 않고 같은 초안의 재발송도 차단한다', async t => {
  const { call, inputs, approve, flags, find } = await setup(t, { response: () => ({ status: 'unverified' }) });
  const { draft_id } = await call(preview, reply(await find()));
  const sent = await approve(draft_id);
  assert.equal(sent.status, 'unverified');
  assert.ok(!sent.completed);
  assert.deepEqual(flags(), [false, false]);
  assert.deepEqual(inputs[0].recipients, []);
  await assert.rejects(approve(draft_id));
  assert.equal(inputs.length, 1);
});

test('승인 누락, 명시 거절, 승인 후 본문·수신자 교체 시도는 전달하지 않는다', async t => {
  const { call, inputs, approve } = await setup(t);
  for (const approval of [{}, { approved: false }, { approved: 'true' },
    { approved: true, body: '바뀐 본문' }, { approved: true, recipients: [colleague] }]) {
    const { draft_id } = await call(preview, note());
    await assert.rejects(call(send, { draft_id, ...approval }));
  }
  await assert.rejects(approve(randomUUID()));
  assert.equal(inputs.length, 0);
});

test('미리보기 뒤 업무가 바뀌면 발송 전에 막는다', async t => {
  const { call, find, inputs, approve, flags, store, id } = await setup(t);
  const { draft_id } = await call(preview, reply(await find()));
  await store.update(id, { memo: '내용 변경' });
  await assert.rejects(approve(draft_id));
  assert.equal(inputs.length, 0);
  assert.deepEqual(flags(), [false, false]);
});

test('미리보기 뒤 같은 길이로 변경된 첨부도 발송 전에 막는다', async t => {
  const { call, find, link, id, inputs, approve, flags } = await setup(t);
  const file = await link(id, '조사 업무', '자료.txt', 'ABC');
  const task_id = await find();
  const { draft_id } = await call(preview, { ...reply(task_id), attachments: [{ task_id, file_index: 0 }] });
  await fs.writeFile(file.path, 'XYZ');
  await assert.rejects(approve(draft_id));
  assert.equal(inputs.length, 0);
  assert.deepEqual(flags(), [false, false]);
});

test('잘못된 수신자·제목·본문·첨부 선택과 기안 항목으로 발송을 준비할 수 없다', async t => {
  const { call, find, inputs, flags, id } = await setup(t);
  const task_id = await find();
  const invalid = [
    { ...note(), subject: ' ' }, { ...note(), body: ' ' }, { ...note(), recipients: [] },
    { ...note(), recipients: [{ name: colleague.name, org: '' }] },
    { ...note(), index: 0 }, { ...note(), task_id }, { ...note(), approved: true },
    { ...reply(task_id), subject: '답장 제목 변경' }, { ...reply(task_id), index: 1 },
    { ...reply(task_id), attachments: [{ task_id, file_index: 10 }] },
    { ...reply(task_id), attachments: [{ path: '임의.txt' }] }, reply(id)
  ];
  for (const args of invalid) await assert.rejects(call(preview, args), JSON.stringify(args));
  assert.equal(inputs.length, 0);
  assert.deepEqual(flags(), [false, false]);
});

test('한 쪽지에 수신자 세 명과 프로젝트 파일 두 개를 묶고 새 미리보기만 승인한다', async t=>{
  const {call,approve,store,inputs,opts,live}=await setup(t);
  const project=path.join(store.dataDir,'project');
  await fs.mkdir(project);
  await store.setWorkProjectFolder(project);
  const paths=['안 내.xlsx','정정.hwp'].map(name=>path.join(project,name));
  for(const file of paths)await fs.writeFile(file,'가상 파일');
  const recipients=[colleague,{name:'가상교사2',org:'다른 학교'},self];
  const request={...note(),recipients,attachments:paths.map(path=>({path}))};
  const stale=await call(preview,note());
  const latest=await call(preview,request);
  assert.deepEqual(latest.recipients,recipients);
  assert.deepEqual(latest.attachments.map(x=>x.name),['안 내.xlsx','정정.hwp']);
  assert.equal(JSON.stringify(latest).includes('project'),false);
  await assert.rejects(approve(stale.draft_id));
  const other=createChatCalendar({...opts,live});
  await assert.rejects(other(send,{draft_id:latest.draft_id,approved:true}));
  other.close();
  assert.equal(inputs.length,0);
  assert.equal((await approve(latest.draft_id)).status,'sent');
  assert.equal(inputs.length,1);
  assert.deepEqual(inputs[0].recipients,recipients);
  assert.deepEqual(inputs[0].attachments.map(f=>f.path),paths);
  await assert.rejects(call(preview,{...request,recipients:recipients.slice().reverse()}));
});

test('이름 중복, 원발신자 중복, 같은 파일 중복, 바깥 폴더 파일 차단',async t=>{
  const {call,store,find,inputs}=await setup(t);
  const folder=path.join(store.dataDir,'project');
  await fs.mkdir(folder);
  await store.setWorkProjectFolder(folder);
  const file=path.join(folder,'자료.txt');
  await fs.writeFile(file,'자료');
  const no=async a=>assert.rejects(call(preview,a));
  await no({...note(),recipients:[colleague,colleague]});
  await no({...reply(await find()),recipients:[{name:'가상 담당자',org:'가상학교'}]});
  await no({...note(),attachments:[{path:file},{path:file}]});
  await no({...note(),attachments:[{path:path.join(store.dataDir,'tasks.json')}]});
  await no({...note(),attachments:[{path:file,sha256:'fake'}]});
  await no({...note(),attachments:[{taskId:'forged',revision:0,file_index:0}]});
  assert.equal(inputs.length,0);
});

test('전송 사이 업무가 바뀌면 보낸 상태만 알리고 자동 완료나 재발송을 하지 않는다',async t=>{
  const {call,store,find,id,inputs,flags,approve}=await setup(t,{response:async()=>{
    await store.update(id,{memo:'동시에 수정한 메모'});
    return verified();
  }});
  const draft=await call(preview,reply(await find()));
  assert.equal(draft.completion.index,0);
  assert.equal((await approve(draft.draft_id)).status,'sent_not_completed');
  assert.deepEqual(flags(),[false,false]);
  await assert.rejects(approve(draft.draft_id));
  assert.equal(inputs.length,1);
});

test('미리보기는 15분 뒤 만료되고 전송 결과가 불분명할 때는 재발송하지 않는다',async t=>{
  let clock=10000;
  const {call,inputs,approve}=await setup(t,{clock:()=>clock,response:()=>{throw Error('timeout');}});
  const first=await call(preview,note());
  clock+=900001;
  await assert.rejects(approve(first.draft_id));
  const second=await call(preview,note());
  assert.equal((await approve(second.draft_id)).status,'unverified');
  await assert.rejects(call(preview,note()));
  assert.equal(inputs.length,1);
});


test('재시작과 연결 키 교체 뒤에도 발송 지문만 유지하고 15분 뒤 제거한다', async t=>{
  let now=Date.now();
  const { call,approve,restart,inputs,store }=await setup(t,{clock:()=>now});
  const req={...note(),recipients:[self,colleague]};
  await approve((await call(preview,req)).draft_id);
  const file=path.join(store.dataDir,'.brity-attempts-v1.json');
  const text=await fs.readFile(file,'utf8');
  for (const value of [store.dataDir,req.body,req.subject,colleague.name,colleague.org,self.name]) {
    assert.ok(!text.includes(value));
  }
  const saved=JSON.parse(text);
  assert.deepEqual(Object.keys(saved).sort(),['entries','salt']);
  assert.equal(saved.entries.length,1);
  assert.deepEqual(Object.keys(saved.entries[0]).sort(),['digest','expires']);
  assert.match(saved.entries[0].digest,/^[0-9a-f]{64}$/);
  const reopened=await restart();
  await assert.rejects(reopened(preview,{...req,recipients:[colleague,self]}),/이미 발송/);
  assert.equal(inputs.length,1);
  now+=900001;
  assert.equal((await reopened(preview,req)).status,'preview');
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
  assert.equal(inputs.length,1);
});

test('보낸함 확인 실패나 연결 중단 뒤에는 재시작해도 재시도하지 않는다',async t=>{
  for(const response of [()=>({status:'unverified'}),()=>{throw Error('lost connection');}]) {
    const {call,approve,restart,inputs,flags}=await setup(t,{response});
    const first=await call(preview,note());
    assert.equal((await approve(first.draft_id)).status,'unverified');
    const reopened=await restart();
    await assert.rejects(reopened(preview,note()),/이미 발송/);
    await assert.rejects(reopened(send,{draft_id:first.draft_id,approved:true}));
    assert.equal(inputs.length,1);
    assert.deepEqual(flags(),[false,false]);
  }
});

test('발송을 시도하지 않은 경우에만 같은 요청을 새로 미리볼 수 있다',async t=>{
  const {call,approve,restart,inputs}=await setup(t,{response:()=>({status:'not_sent',stage:'files'})});
  const draft=await call(preview,note());
  assert.equal((await approve(draft.draft_id)).status,'not_sent');
  const reopened=await restart();
  assert.equal((await reopened(preview,note())).status,'preview');
  assert.equal(inputs.length,1);
});

test('불완전한 중복 방지 기록이 있으면 덮어쓰거나 발송하지 않는다',async t=>{
  const {call,approve,store,inputs}=await setup(t);
  const draft=await call(preview,note());
  const file=path.join(store.dataDir,'.brity-attempts-v1.json');
  await fs.writeFile(file,'{');
  await assert.rejects(approve(draft.draft_id),/이전 발송/);
  assert.equal(await fs.readFile(file,'utf8'),'{');
  assert.equal(inputs.length,0);
});

test('각기 미리보기를 만든 두 앱도 같은 쪽지를 두 번 발송할 수 없다',async t=>{
  const {store,inputs}=await setup(t);
  const {createDispatch}=require('../chat-send');
  const invoke=async request=>{
    inputs.push(request);
    const data=JSON.parse(await fs.readFile(path.join(store.dataDir,'.brity-attempts-v1.json'),'utf8'));
    assert.equal(data.entries.length,1);
    return verified();
  };
  const args={store,sendReply:invoke};
  const a=createDispatch(args);
  t.after(a.close);
  const aSession=randomUUID(), bSession=randomUUID();
  const x=await a({name:preview,action:note(),session:aSession});
  const b=createDispatch(args);
  t.after(b.close);
  const y=await b({name:preview,action:note(),session:bSession});
  const pair=await Promise.allSettled([
    a({name:send,session:aSession,action:{draft_id:x.draft_id,approved:true}}),
    b({name:send,session:bSession,action:{draft_id:y.draft_id,approved:true}})
  ]);
  assert.equal(inputs.length,1);
  assert.equal(pair.filter(r=>r.value?.status==='sent').length,1);
  assert.equal(pair.filter(r=>r.status==='rejected').length,1);
});

test('수동 첨부는 선택 목록에서 두 번 확인하고 회신할 일이 따로 없으면 원문만 답장한다',async t=>{
  const {store,id,opts,inputs}=await setup(t);
  await store.update(id,{type:'할 일',title:'안내문 검토',reply:false,dates:[
    {kind:'까지',date:'2026-12-20',label:'검토 기록'}
  ]});
  const task=store.getTask(id);
  const path1=path.join(store.dataDir,'가상 선택 파일.txt');
  await fs.writeFile(path1,'가상 결과');
  const picked=new Set([path1]);
  const seen=[];
  const dispatch=require('../chat-send').createDispatch({...opts,resolvePickedFile:async file=>{
    seen.push(file);
    return picked.has(file) ? file : undefined;
  }});
  t.after(dispatch.close);
  const session=randomUUID();
  const action={kind:'reply',body:'안내 감사합니다.',attachments:[{path:path1}]};
  const ask=(a=action)=>dispatch({name:preview,session,taskId:id,revision:task.revision,action:a});
  const submit=draft_id=>dispatch({name:send,session,action:{draft_id,approved:true}});
  await assert.rejects(ask({...action,index:0}));
  await assert.rejects(ask({...action,attachments:[{path:path.join(store.dataDir,'tasks.json')}]}));
  const first=await ask();
  picked.clear();
  await assert.rejects(submit(first.draft_id));
  assert.equal(inputs.length,0);
  picked.add(path1);
  seen.length=0;
  const draft=await ask();
  assert.equal(draft.completion,null);
  assert.deepEqual(draft.attachments.map(f=>f.name),[path.basename(path1)]);
  assert.deepEqual(await submit(draft.draft_id),{status:'sent',completed:false,retry:false});
  assert.deepEqual(seen,[path1,path1]);
  assert.equal(inputs.length,1);
  assert.equal(inputs[0].note.id,'sample');
  assert.equal(store.getTask(id).revision,task.revision);
});

test('직접 답장은 채팅 권한 없이 선택한 업무와 파일만 쓰고, 중복 클릭은 한 번만 처리한다', async t=>{
  const {store,id,opts,inputs,flags}=await setup(t,{allowSend:false});
  const file=path.join(store.dataDir,'직접고른자료.xlsx');
  await fs.writeFile(file,'모의 자료');
  const choose=async options=>{
    assert.ok(options.filters[0].extensions.includes('xlsx'));
    assert.ok(!options.filters[0].extensions.includes('exe'));
    return {filePaths:[file]};
  };
  const api=require('../manual-reply').createManualReply({...opts,available:()=>true,choose});
  t.after(()=>api.close());
  assert.equal(api.ready(),true);
  const [picked]=await api.pick(id);
  assert.deepEqual(Object.keys(picked).sort(),['name','token']);
  assert.equal(picked.name,'직접고른자료.xlsx');
  assert.equal(inputs.length,0);
  const revision=store.getTask(id).revision;
  const send=()=>api.send(id,revision,'가상 결과를 회신합니다.',[picked.token]);
  const attempts=await Promise.allSettled([send(),send()]);
  assert.equal(attempts.filter(x=>x.status==='rejected').length,1);
  assert.deepEqual(attempts.find(x=>x.status==='fulfilled').value,{status:'sent',completed:true,retry:false});
  assert.equal(inputs.length,1);
  assert.equal(inputs[0].note.id,'sample');
  assert.deepEqual(inputs[0].attachments.map(x=>x.path),[file]);
  assert.equal(inputs[0].autoSend,true);
  assert.deepEqual(flags(),[true,false]);
  await assert.rejects(api.send(id,store.getTask(id).revision,'다른 내용',[picked.token]));
  assert.equal(inputs.length,1);
});

test('직접 답장의 선택 취소, 파일 바꿔치기, 만료, 권한 없는 판과 원문 변경은 발송하지 않는다', async t=>{
  const {store,id,opts,inputs}=await setup(t);
  const file=path.join(store.dataDir,'원본.docx');
  await fs.writeFile(file,'ABC');
  let now=Date.now(),selection={canceled:true};
  const options={...opts,available:()=>true,clock:()=>now,choose:async()=>selection};
  const create=require('../manual-reply').createManualReply;
  for(const args of [{edition:'goe'},{demo:true},{available:()=>false}]){
    const disabled=create({...options,...args});
    assert.equal(disabled.ready(),false);
    await assert.rejects(disabled.pick(id));
    await assert.rejects(disabled.send(id,store.getTask(id).revision,'테스트',[]));
    disabled.close();
  }
  const api=create(options);
  t.after(()=>api.close());
  assert.deepEqual(await api.pick(id),[]);
  selection={filePaths:[path.join(store.dataDir,'tasks.json')]};
  await assert.rejects(api.pick(id));
  selection={filePaths:[file]};
  const [picked]=await api.pick(id);
  const revision=store.getTask(id).revision;
  const send=(...tokens)=>api.send(id,revision,'본문',tokens);
  await assert.rejects(send(file));
  await assert.rejects(send(picked.token,picked.token));
  await assert.rejects(api.send(id,revision+1,'본문',[]));
  await fs.writeFile(file,'XYZ');
  await assert.rejects(send(picked.token),/바뀌었/);
  const [next]=await api.pick(id);
  const task=store.getTask(id);
  const saved=task.noteId;
  store.notes.set('other',{...store.notes.get(saved),id:'other'});
  task.noteId='other';
  try { await assert.rejects(send(next.token)); } finally {task.noteId=saved;}
  now+=900001;
  await assert.rejects(send(next.token));
  assert.equal(inputs.length,0);
});

test('직접 답장의 전송 여부가 불분명하면 채팅으로도 같은 내용은 발송하지 않는다',async t=>{
  const {store,id,opts,call,find,inputs,flags}=await setup(t,{response:()=>({status:'unverified'})});
  const api=require('../manual-reply').createManualReply({...opts,available:()=>true});
  t.after(()=>api.close());
  const args=reply(await find());
  const result=await api.send(id,store.getTask(id).revision,args.body,[]);
  assert.deepEqual(result,{status:'unverified',completed:false,retry:false});
  assert.deepEqual(flags(),[false,false]);
  await assert.rejects(call(preview,args),/이미 발송/);
  assert.equal(inputs.length,1);
});
