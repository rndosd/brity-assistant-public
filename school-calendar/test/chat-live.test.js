'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {CalendarStore}=require('../store');
const {createChatCalendar,serve}=require('../chat-mcp');
const {startLive,connectLive}=require('../chat-live');
const {Readable}=require('node:stream');

async function setup(t,edition='brity',sendReply=async()=>({status:'unverified'})){
 const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'chat-live-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const inboxDir=path.join(root,'inbox'),dataDir=path.join(root,'calendar-data');
 const notes=path.join(inboxDir,'notes');
 await fs.mkdir(notes,{recursive:true});
 const note={id:'sample',title:'설문 정정 요청',sender:'가상 담당자',datetime:'2026-12-17 09:20',verified:true,body:'최종 양식',saved:[]};
 await fs.writeFile(path.join(notes,'sample.json'),JSON.stringify(note));
 const store=new CalendarStore({inboxDir,dataDir});await store.init();await store.refresh();
 const id=store.tasks[0].id;
 await store.update(id,{type:'할 일',title:'설문 업무',reply:true,dates:[
    {kind:'까지',date:'2026-12-18',label:'설문 회신'},{kind:'까지',date:'2026-12-21',label:'내부 기안'}]});
 const token=randomBytes(32).toString('hex');
 const opts={store,token,edition,inboxDir,dataDir,sendReply,
   todayMeal:async date=>({date,meals:[{kind:'중식',items:['밥','국']} ]})};
 const server=await startLive(opts);
 t.after(()=>server.close());
 const live=connectLive(opts);
 const call=createChatCalendar({...opts,live});
 const getId=async()=> (await call('search_calendar_tasks',{query:'설문'})).results[0].task_id;
 return {opts,live,store,id,call,getId};
}

test('기존 읽기 연결은 쓰기·답장 권한이 없고 GOE에는 브리티 답장이 없다',async t=>{
 const {opts,live,getId}=await setup(t,'goe');
 const list=async o=>{
   const lines=[];
   await serve(o,Readable.from(['{"id":1,"jsonrpc":"2.0","method":"tools/list"}\n']),{write:x=>lines.push(JSON.parse(x))});
   return lines[0].result.tools.map(x=>x.name);
 };
 assert.equal((await list(opts)).length,5);
 assert.equal((await list({...opts,live})).includes('prepare_brity_reply'),false);
 assert.equal((await list({...opts,live,edition:'brity'})).length,10);
 assert.equal((await list({...opts,live})).includes('prepare_brity_note'),false);
 await assert.rejects(createChatCalendar(opts)('update_calendar_task',{task_id:await getId(),op:'done',done:true,index:0}));
 await assert.rejects(connectLive({...opts,token:'a'.repeat(64)})({name:'get_calendar_meal',action:{date:'2026-12-17'}}));
});

test('앱과 통신해 메모·마감 변경, 날짜별 완료·취소. 오래된 업무와 외부 발송 증거 거절',async t=>{
 const {call,store,id,getId}=await setup(t);
 const original=await getId();
 const note=(await call('search_calendar_notes',{query:'정정'})).results[0];
 const detail=await call('get_calendar_note',{note_id:note.note_id});
 assert.equal(detail.tasks[0].title,'설문 업무');
 const change=(task_id,a)=>call('update_calendar_task',{task_id,...a});
 await assert.rejects(change(original,{op:'reply_sent',index:0,receipt:{verified:true}}));
 await change(original,{op:'memo',mode:'append',text:'정정 양식 반영'});
 await assert.rejects(change(original,{op:'memo',mode:'replace',text:'이전 버전'}));
 const [row]=(await call('search_calendar_tasks',{from:'2026-12-21'})).results;
 assert.equal(row.dates[0].index,1);
 await change(row.task_id,{op:'done',index:1,done:true});
 assert.deepEqual(store.getTask(id).dates.map(d=>d.done),[false,true]);
 await change(await getId(),{op:'done',index:1,done:false});
 assert.equal(store.getTask(id).memo,'정정 양식 반영');
 await change(await getId(),{op:'flags',importance:2,pinned:true});
 assert.equal(store.getTask(id).importance,2);
 await change(await getId(),{op:'edit',dates:[{kind:'까지',date:'2026-12-24',label:'새 설문 회신'}]});
 assert.equal(store.getTask(id).dates[0].date,'2026-12-24');
 await assert.rejects(store.setRepeat(id,'week',0),/바뀌/);
 await change(await getId(),{op:'done',index:0,done:true});
 assert.equal((await call('get_calendar_task',{task_id:await getId()})).done,true);
});

test('연결 파일은 업무별 검증, 화면에는 이름만 공개. 발송 확인 후 지정 회신만 완료',async t=>{
 let calls=0;
 const {call,store,id,getId}=await setup(t,'brity',async input=>{
    calls++;assert.equal(input.note.id,'sample');assert.match(input.attachment,/완성.xlsx$/);
    return {status:'verified',sentId:'sent_12',sentAt:new Date().toISOString()};
 });
 const folder=path.join(store.dataDir,'tasks',id);await fs.mkdir(folder,{recursive:true});
 const file=path.join(folder,'완성.xlsx');await fs.writeFile(file,'test');
 await call('update_calendar_task',{task_id:await getId(),op:'result',path:file});
 assert.equal(store.taskView(store.getTask(id)).resultFiles[0].path,undefined);
 const result=(await call('search_calendar_tasks',{query:'완성.xlsx'})).results[0];
 const task_id=result.task_id;
 assert.equal((await call('get_calendar_task',{task_id})).result_files[0].name,'완성.xlsx');
 const send=index=>call('prepare_brity_reply',{task_id,body:'가상 답장',index,file_index:0});
 await assert.rejects(send(1));
 assert.deepEqual(await send(0),{status:'sent',completed:true});
 await assert.rejects(send(0));
 assert.equal(calls,1);assert.deepEqual(store.getTask(id).dates.map(d=>d.done),[true,false]);
});

test('새 쪽지는 원문 없이 준비하고 소속 누락, 잘못된 첨부, 전송 지시는 거부한다',async t=>{
 const inputs=[];
 const {call,store,id,getId}=await setup(t,'brity',async input=>{inputs.push(input);return {status:'prepared'};});
 const args={recipient:'나에게',subject:'가상 안내',body:'수량표입니다.'};
 const compose=a=>call('prepare_brity_note',{...args,...a});
 await assert.rejects(compose({recipient:'가상 선생님'}));
 await assert.rejects(compose({file_index:0}));
 await assert.rejects(compose({send:true}));
 await assert.rejects(compose({subject:' '}));
 assert.deepEqual(await compose({}),{status:'prepared',retry:false,completed:false});
 assert.equal(inputs[0].compose,true);
 assert.equal(inputs[0].attachment,'');
 const folder=path.join(store.dataDir,'tasks',id);await fs.mkdir(folder,{recursive:true});
 const file=path.join(folder,'수량표.xlsx');await fs.writeFile(file,'test');
 await call('update_calendar_task',{task_id:await getId(),op:'result',path:file});
 await compose({recipient:'가상 선생님',organization:'가상학교',task_id:await getId(),file_index:0});
 assert.equal(inputs.length,2);
 assert.equal(inputs[1].attachment,file);
 assert.equal(inputs[1].organization,'가상학교');
 assert.deepEqual(store.getTask(id).dates.map(d=>d.done),[false,false]);
});

test('발송 확인 실패 시 업무에 손대지 않음. 시정표와 급식 연결은 독립적으로 유지',async t=>{
 const {store,call,id,getId}=await setup(t);
 const sent=await call('prepare_brity_reply',{task_id:await getId(),body:'가상 답장',index:0});
 assert.equal(sent.completed,false);assert.equal(sent.retry,false);assert.equal(store.getTask(id).dates[0].done,false);
 await store.setLessonPlan({mode:'homeroom',schedule:[['국어','','','',''],['','','','','']],changes:{}});
 const args={lesson_id:'homeroom|2026-12-14|1',expected_cell:'국어',cell:'실과',op:'change_lesson'};
 assert.equal((await call('update_calendar_lesson',args)).cell,'실과');
 await assert.rejects(call('update_calendar_lesson',args));
 const meal=await call('get_calendar_meal',{date:'2026-12-17'});
 assert.deepEqual(meal.meals[0].items,['밥','국']);
});
