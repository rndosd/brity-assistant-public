'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {Readable}=require('node:stream');
const {createChatCalendar,serve}=require('../chat-mcp');

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'calendar-conversation-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const inboxDir=path.join(root,'inbox'),dataDir=path.join(root,'data'),outputDir=path.join(root,'output');
  const notes=path.join(inboxDir,'notes');
  for (const folder of [notes,dataDir,outputDir]) await fs.mkdir(folder,{recursive:true});
  async function write(id,body) {
    const dir=path.join(inboxDir,'files',id);
    await fs.mkdir(dir,{recursive:true});
    const file=path.join(dir,'안내.txt');
    await fs.writeFile(file,'작업 자료 '+id);
    await fs.writeFile(path.join(notes,id+'.json'),JSON.stringify({id,body,sender:'가상교무',verified:true,
      datetime:'2026-12-0'+(id==='a'?1:2)+' 08:00',title:'현장체험학습',files:['안내.txt','미수집.pdf'],
      saved:[{name:'안내.txt',path:file}]}));
  }
  await write('a','최초 마감 10일');
  await write('b','정정 마감 12일');
  const task={id:randomUUID(),noteId:'b',title:'계획 제출',type:'할 일',memo:'서식 변경',importance:2,
    dates:[{date:'2026-12-10',done:true},{date:'2026-12-12',done:false}]};
  await fs.writeFile(path.join(dataDir,'tasks.json'),JSON.stringify([task]));
  const opts={inboxDir,dataDir,edition:'brity'};
  const call=createChatCalendar(opts);
  t.after(()=>call.close());
  return {opts,outputDir,write,call};
}

test('원문을 먼저 찾고 선택한 한 건의 첨부만 읽는다. 현재 공유 카드와 기록은 건드리지 않는다',async t=>{
  const {call,opts,outputDir}=await fixture(t);
  const file=path.join(opts.dataDir,'tasks.json');
  const before=await fs.readFile(file);
  const {results}=await call('search_calendar_notes',{query:'가상교무 정정',from:'2026-12-02',has_attachment:true});
  assert.equal(results.length,1);
  assert.equal(results[0].body,undefined);
  const {note_id}=results[0];
  const note=await call('get_calendar_note',{note_id});
  assert.equal(note.uncollected,1);
  assert.equal(note.attachments[1].attachment_id,undefined);
  assert.ok(!JSON.stringify(note).includes(opts.inboxDir));
  const got=await call('read_calendar_attachment',{note_id,attachment_id:note.attachments[0].attachment_id});
  assert.equal(got.text,'작업 자료 b');
  assert.equal(got.path,undefined);
  assert.deepEqual(await fs.readdir(outputDir),[]);
  assert.deepEqual(await fs.readFile(file),before);
  assert.deepEqual(await fs.readdir(opts.dataDir),['tasks.json']);
});
test('다른 쪽지·다른 연결·변경된 원문과 임의 경로를 거절한다',async t=>{
  const {call,opts,write}=await fixture(t);
  const {results:[b,a]}=await call('search_calendar_notes',{query:'체험학습'});
  const note=await call('get_calendar_note',{note_id:b.note_id});
  const attachment_id=note.attachments[0].attachment_id;
  await assert.rejects(call('read_calendar_attachment',{note_id:a.note_id,attachment_id}));
  await assert.rejects(createChatCalendar(opts)('get_calendar_note',{note_id:b.note_id}));
  await assert.rejects(call('get_calendar_note',{note_id:b.note_id,path:'other'}));
  await write('b','새 정정본');
  await assert.rejects(call('read_calendar_attachment',{note_id:b.note_id,attachment_id}),/바뀌/);
});
test('한 폴더에 같은 이름을 두 번 받아도 원본과 다른 쪽지를 덮어쓰지 않는다',async t=>{
  const {opts,outputDir}=await fixture(t);
  const call=createChatCalendar({...opts,outputDir});
  const {results}=await call('search_calendar_notes',{query:'안내.txt'});
  assert.equal(results.length,2);
  const paths=[];
  for (const {note_id} of results) {
    const note=await call('get_calendar_note',{note_id});
    const file=await call('read_calendar_attachment',{note_id,attachment_id:note.attachments[0].attachment_id});
    paths.push(file.path);
  }
  assert.notEqual(paths[0],paths[1]);
  assert.equal(await fs.readFile(paths[0],'utf8'),'작업 자료 b');
  assert.equal(await fs.readFile(paths[1],'utf8'),'작업 자료 a');
});
test('메모로 업무 검색, 미완료 날짜 필터, 연결된 쪽지 열기',async t=>{
  const {call}=await fixture(t);
  const {results:[item]}=await call('search_calendar_tasks',{query:'서식 변경',done:false});
  assert.equal(item.dates.length,1);
  const task=await call('get_calendar_task',{task_id:item.task_id});
  assert.equal(task.importance,2);
  assert.equal(task.dates.length,2);
  assert.match((await call('get_calendar_note',{note_id:task.note_id})).body,/정정/);
});
test('한 건일 때만 지정한 첨부를 열고 미수집이나 여러 후보는 구분한다',async t=>{
 const {call}=await fixture(t);
 const args={open_unique:true,attachment_name:'안내.txt'};
 const multi=await call('search_calendar_notes',{...args,query:'체험학습',limit:1});
 assert.equal(multi.more,true);assert.equal(multi.note,undefined);assert.equal(multi.file,undefined);
 const one=await call('search_calendar_notes',{...args,query:'정정'});
 assert.match(one.note.body,/12일/);assert.equal(one.file.text,'작업 자료 b');
 const missing=await call('search_calendar_notes',{...args,query:'정정',attachment_name:'미수집.pdf'});
 assert.equal(missing.file_status,'uncollected');assert.equal(missing.file,undefined);
 await assert.rejects(call('search_calendar_notes',{query:'정정',attachment_name:'안내.txt'}));
});
test('검색 중 원문 삭제와 정정은 업무 조회와 첨부 바로 열기에 반영한다',async t=>{
 const {call,opts,write}=await fixture(t);
 const {results:[task]}=await call('search_calendar_tasks',{query:'서식 변경'});
 await write('b','다른 내용');
 assert.equal((await call('search_calendar_notes',{query:'정정',open_unique:true})).results.length,0);
 await fs.unlink(path.join(opts.inboxDir,'notes','b.json'));
 await assert.rejects(call('get_calendar_task',{task_id:task.task_id}));
 assert.equal((await call('search_calendar_tasks',{query:'서식 변경'})).results.length,0);
});
test('stdio 세션은 검색 전용이고 광범위한 빈 요청과 잘못된 날짜는 거부한다',async t=>{
  const {opts}=await fixture(t);
  const lines=[];
  const requests=[['initialize',{}],['tools/list',{}],...['','a','    ','시험'].map(query=>
    ['tools/call',{name:'search_calendar_notes',arguments:{query,...(query==='시험'?{from:'2026-02-30'}:{})}}]),
    ['tools/call',{name:'search_calendar_tasks',arguments:{}}],
    ['tools/call',{name:'search_calendar_notes',arguments:{query:'연수'}}]];
  await serve(opts,Readable.from(requests.map(([method,params],id)=>JSON.stringify({id,method,params,jsonrpc:'2.0'})+'\n')),
    {write:line=>lines.push(JSON.parse(line))});
  assert.equal(lines[1].result.tools.length,5);
  assert.equal(lines.length,8);
  for(const line of lines.slice(2,-1))assert.equal(line.result.isError,true);
  assert.deepEqual(JSON.parse(lines.at(-1).result.content[0].text).results,[]);
});

test('업무 검색은 원문 검증 후 페이지를 세고 해당 원문 외에는 열지 않는다',async t=>{
  const {opts,call}=await fixture(t);
  const notes=path.join(opts.inboxDir,'notes');
  await fs.writeFile(path.join(notes,'unverified.json'),JSON.stringify({id:'unverified',title:'검증 전',body:'비공개',verified:false}));
  const task=(noteId,title)=>({id:randomUUID(),noteId,type:'할 일',title});
  const rows=[task('missing','제출 누락'),task('unverified','제출 검증 전'),task('../a','제출 경로'),
    task('b','제출 하나'),task('a','별개'),task('b','제출 둘'),task(null,'제출 셋')];
  await fs.writeFile(path.join(opts.dataDir,'tasks.json'),JSON.stringify(rows));
  const open=fs.open, reads=[];
  t.mock.method(fs,'open',async(...args)=>{reads.push(path.basename(args[0]));return open(...args)});
  const result=await call('search_calendar_tasks',{query:'제출',limit:1,offset:1});
  assert.equal(result.more,true);
  assert.deepEqual(result.results.map(row=>row.title),['제출 둘']);
  assert.ok(!reads.includes('a.json'));
  assert.equal(reads.filter(name=>name==='b.json').length,1);
  await fs.unlink(path.join(notes,'b.json'));
  const last=await call('search_calendar_tasks',{query:'제출',limit:1});
  assert.equal(last.more,false);
  assert.deepEqual(last.results.map(row=>row.title),['제출 셋']);
});

test('반복 검색 시 같은 쪽지의 첨부도 권한 철회 후에는 열리지 않는다',async t=>{
  const {opts}=await fixture(t);
  let allowed=true;
  const call=createChatCalendar({...opts,authorize:async()=>allowed});
  t.after(()=>call.close());
  const args={query:'정정',open_unique:true,attachment_name:'안내.txt'};
  assert.equal((await call('search_calendar_notes',args)).file.text,'작업 자료 b');
  const result=await call('search_calendar_notes',args);
  assert.equal(result.file.text,'작업 자료 b');
  allowed=false;
  await assert.rejects(call('search_calendar_notes',args),/권한/);
  await assert.rejects(call('read_calendar_attachment',{note_id:result.results[0].note_id,attachment_id:result.note.attachments[0].attachment_id}),/권한/);
});

test('텍스트는 임시 사본 없이 읽고 내용 변경과 삭제를 다시 확인한다',async t=>{
  const {opts,call}=await fixture(t);
  const args={query:'정정',open_unique:true,attachment_name:'안내.txt'};
  const temp=t.mock.method(fs,'mkdtemp');
  const first=await call('search_calendar_notes',args);
  assert.equal(first.file.text,'작업 자료 b');
  const file=path.join(opts.inboxDir,'files','b','안내.txt');
  await fs.writeFile(file,'\uFEFF수정 자료 b');
  const second=await call('search_calendar_notes',args);
  assert.notEqual(second.file.sha256,first.file.sha256);
  assert.equal(second.file.text,'수정 자료 b');
  assert.equal(temp.mock.callCount(),0);
  await fs.unlink(file);
  await assert.rejects(call('search_calendar_notes',args));
});

test('문서 본문은 같은 세션에서만 재사용하고 파일 변경·삭제를 매번 확인한다',async t=>{
  const {opts,call}=await fixture(t);
  const file=path.join(opts.inboxDir,'files','b','안내.hwpx');
  await fs.writeFile(file,'원본');
  await fs.writeFile(path.join(opts.inboxDir,'notes','b.json'),JSON.stringify({
    id:'b',title:'가상 문서',body:'정정',verified:true,saved:[{name:'안내.hwpx',path:file}]
  }));
  const parser=t.mock.method(require('../hwpx-text'),'readHwpxText',f=>fs.readFile(f,'utf8'));
  const args={query:'정정',open_unique:true,attachment_name:'안내.hwpx'};
  for(let i=0;i<2;i++)assert.equal((await call('search_calendar_notes',args)).file.text,'원본');
  assert.equal(parser.mock.callCount(),1);
  const other=createChatCalendar(opts);
  t.after(()=>other.close());
  assert.equal((await other('search_calendar_notes',args)).file.text,'원본');
  assert.equal(parser.mock.callCount(),2);
  await fs.writeFile(file,'수정');
  assert.equal((await call('search_calendar_notes',args)).file.text,'수정');
  assert.equal(parser.mock.callCount(),3);
  await fs.unlink(file);
  await assert.rejects(call('search_calendar_notes',args));
});
