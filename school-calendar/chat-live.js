'use strict';
const crypto=require('node:crypto');
const path=require('node:path');
const net=require('node:net');
const {execFile}=require('node:child_process');
const {applyTaskAction,resultPath}=require('./chat-actions');
const {applySchoolAction}=require('./chat-school');
const {CalendarError}=require('./store');

function check(ok,msg='요청 대상을 다시 확인해 주세요.') {
  if(!ok) throw new CalendarError(msg);
}
const ops=['edit','memo','flags','repeat','done','result'];
const text={type:'string'};
const int={type:'integer',minimum:0};
const fileIndex={...int,description:'Zero-based linked result index returned by get_calendar_task.'};
const index={description:'Original date index, null for an undated task. Use all only for explicit bulk completion.',anyOf:[int,{type:'null'},{const:'all'}]};
const bool={type:'boolean'};
function tool(name,description,properties,required) {
  return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}};
}

function liveTools(edition,allowSend=false) {
  const tools=[
    tool('update_calendar_task','Change an explicitly requested existing task. Read first. Supply all dates in order for rescheduling. Re-read after changing.',{
      task_id:text,op:{enum:ops},title:text,type:text,reply:bool,
      dates:{type:'array',items:{type:'object',properties:{date:text,end:text,kind:text,label:text,time:text,received:bool},required:['kind','date'],additionalProperties:false}},
      mode:{enum:['append','replace']},text,importance:{type:'integer',minimum:0,maximum:2},pinned:bool,
      every:{enum:['week','2weeks','month','none']},index,done:bool,
      path:{type:'string',description:'For result only. Existing document in the user-selected project folder or task folder.'}
    },['task_id','op']),
    tool('update_calendar_lesson','Change only the requested lesson occurrence, memo, or linked file. File replacement uses a previously linked task result.',{
      op:{enum:['replace_lesson_memo','change_lesson','restore_lesson','replace_lesson_file']},lesson_id:text,
      expected_cell:text,cell:text,memo:text,expected_memo:text,index:int,expected_name:text,task_id:text,file_index:fileIndex
    },['op','lesson_id']),
    tool('get_calendar_meal','Read the school lunch menu for a requested date from the configured school.',{date:text},['date'])
  ];
  if(edition==='brity') tools.push(tool('prepare_brity_reply',
    'Prepare a single reply for the original sender. The teacher sends in Brity. Only a verified sent message can complete the specified reply item. Never retry an uncertain send.',{
      task_id:text,body:text,index:{anyOf:[int,{type:'null'}]},file_index:fileIndex
    },['task_id','body','index']));
  if(edition==='brity') tools.push(tool('prepare_brity_note',
    'Open one new Brity draft. Specify recipient "나에게" or one exact name and organization. The user selects any unresolved recipient and presses Send. Never retry an uncertain draft. Optional attachment requires task_id and file_index together.',{
      recipient:text,organization:text,subject:text,body:text,task_id:text,file_index:fileIndex
    },['recipient','subject','body']));
  if(edition==='brity' && allowSend===true)tools.push(...require('./chat-send').sendTools);
  return tools;
}

// A preview may preload Windows libraries only. A process is single-use:
// no draft data, UI handles or delivery state can cross approvals.
function createReplyRunner(collector) {
  let standby;
  function launch(warm) {
    const args=['-NoProfile','-NonInteractive','-File',path.join(__dirname,'chat-reply.ps1')];
    if(warm)args.push('-WarmCollector',collector);
    let child;
    const output=new Promise(resolve=>{
      const uncertain={status:'unverified'};
      child=execFile('pwsh.exe',args,{windowsHide:true,timeout:warm?260000:165000,maxBuffer:32768,encoding:'utf8'},(err,out)=>{
        if(err)return resolve(uncertain);
        try {resolve(JSON.parse(out.trim()));}catch{resolve(uncertain);}
      });
      child.stdin.on('error',()=>{});
    });
    return {child,output};
  }
  function close() {
    if(!standby)return;
    const old=standby;
    standby=null;
    clearTimeout(old.expire);
    old.child.stdin.end();
  }
  function warm() {
    if(standby || !collector || process.platform!=='win32')return;
    const item=launch(true);
    standby=item;
    item.expire=setTimeout(close,90000).unref();
    item.child.once('close',()=>{ if(standby===item)close(); });
  }
  function run(input) {
    const item=standby || launch(false);
    standby=null;
    clearTimeout(item.expire);
    const timer=setTimeout(()=>{if(item.child.exitCode===null)item.child.kill();},165000).unref();
    item.child.stdin.end(JSON.stringify(input)+'\n');
    return item.output.finally(()=>clearTimeout(timer));
  }
  return {warm,run,close};
}
async function hashFile(file){
  if(!file)return '';
  const hash=crypto.createHash('sha256');
  for await(const chunk of require('node:fs').createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}
async function chooseFile(store,task,i){
  check(task&&Number.isInteger(i)&&i>=0&&task.resultFiles?.[i]);
  return resultPath(store,task.id,task.resultFiles[i].path);
}
function liveHandler({store,edition,todayMeal,publish=()=>{},collector,sendReply,allowSend=false,clock}){
  let sending=false;
  const runner=sendReply?null:createReplyRunner(collector);
  sendReply=sendReply||runner.run;
  const rules=liveTools(edition,allowSend);
  const dispatch=edition==='brity' && allowSend===true &&
    require('./chat-send').createDispatch({store,collector,sendReply,publish,clock});
  async function handle({name,taskId,revision,action:a,session}){
    const rule=rules.find(t=>t.name===name);
    check(rule&&a&&typeof a==='object'&&!Array.isArray(a));
    const schema=rule.inputSchema;
    check(Object.keys(a).every(k=>k!=='task_id'&&Object.hasOwn(schema.properties,k)));
    check(schema.required.every(k=>k==='task_id'?taskId:Object.hasOwn(a,k)));
    if(name==='preview_brity_message'||name==='send_brity_message'){
      check(dispatch && !sending,'다른 쪽지를 처리하고 있습니다.');
      sending=true;
      try{
        const result=await dispatch({name,taskId,revision,action:a,session});
        if(result.status==='preview')runner?.warm();
        return result;
      }
      finally{sending=false;}
    }
    const task=taskId&&store.getTask(taskId);
    if(task)check(!task.chatSource&&!task.candidate&&Number.isSafeInteger(revision)&&revision===task.revision,'업무가 변경됐습니다. 다시 검색해 주세요.');
    let result;
    if(name==='get_calendar_meal')return applySchoolAction(store,{op:'get_meal',date:a.date},{todayMeal});
    if(name==='update_calendar_lesson'){
      check(schema.properties.op.enum.includes(a.op));
      const {file_index,...action}=a;
      if(a.op==='replace_lesson_file')action.file_id='linked';
      if(a.op==='replace_lesson_memo')check(typeof a.expected_memo==='string','현재 수업 메모를 먼저 확인해 주세요.');
      if(a.op==='change_lesson'||a.op==='restore_lesson')check(typeof a.expected_cell==='string','현재 교시를 먼저 확인해 주세요.');
      result=await applySchoolAction(store,action,{resolveFile:()=>chooseFile(store,task,file_index)});
    }else if(name==='update_calendar_task'){
      check(ops.includes(a.op));
      await applyTaskAction(store,taskId,revision,a);
      result={status:'saved',revision:store.getTask(taskId).revision};
    }else if(name==='prepare_brity_note'){
      const clean=(s,max)=>typeof s==='string'&&s.trim().length>0&&s.length<=max&&!/[\x00-\x1f]/.test(s);
      check(!sending&&clean(a.subject,120)&&clean(a.recipient,60)&&
        (a.recipient==='나에게'?a.organization===undefined:clean(a.organization,120))&&
        typeof a.body==='string'&&a.body.trim()&&a.body.length<=4000&&!a.body.includes('\0')&&
        (taskId!==undefined)===(a.file_index!==undefined),'받는 분과 소속, 제목, 본문 및 첨부 선택을 확인해 주세요.');
      sending=true;
      try{
        const attachment=a.file_index===undefined?'':await chooseFile(store,task,a.file_index);
        const sha256=await hashFile(attachment);
        if(task)check(store.getTask(taskId).revision===revision);
        const receipt=await sendReply({collector,compose:true,recipient:a.recipient.trim(),organization:a.organization?.trim(),
          subject:a.subject.trim(),body:a.body.trim(),attachment,sha256});
        return {status:receipt?.status==='prepared'?'prepared':'unverified',retry:false,completed:false};
      }finally{sending=false;}
    }else{
      const note=store.notes.get(task.noteId);
      check(edition==='brity'&&!sending&&note?.verified===true&&store.inbox.status==='ready'&&
        typeof a.body==='string'&&a.body.trim()&&a.body.length<=4000&&!a.body.includes('\0'));
      const box=a.index===null?null:task.dates[a.index];
      const label=box?.label||task.title;
      check(require('./renderer/task-model').boxes(task).some(b=>b.index===a.index&&!b.done)&&
        /회신|답장/.test(label)&&!/기안|결재|상신/.test(label)&&!task.replied,'미완료 회신 업무 하나를 지정해 주세요.');
      sending=true;
      try {
        const attachment=a.file_index===undefined?'':await chooseFile(store,task,a.file_index);
        const sha256=await hashFile(attachment);
        const {id,title,sender,datetime,body}=note;
        check(store.getTask(taskId).revision===revision&&store.notes.get(id)===note);
        const receipt=await sendReply({collector,note:{id,title,sender,datetime,body},body:a.body.trim(),attachment,sha256});
        const pending={status:'unverified',completed:false,retry:false};
        if(receipt?.status!=='verified'||!receipt.sentId)return pending;
        try {
          await applyTaskAction(store,taskId,revision,{op:'reply_sent',index:a.index,
            receipt:{verified:true,noteId:id,sentId:receipt.sentId,sentAt:receipt.sentAt}});
          result={status:'sent',completed:true};
        }catch{return {...pending,status:'sent_not_completed'};}
      }finally{sending=false;}
    }
    publish();
    return result;
  }
  handle.close=()=>{runner?.close(); if(dispatch)dispatch.close();};
  return handle;
}

// Same-machine, explicit opt-in. The token is never sent in an MCP request.
// A per-connection challenge prevents replay of a previously signed action.
function endpoint({edition,token,dataDir}){
  check(typeof token==='string'&&/^[a-fA-F0-9]{64}$/.test(token),'편집 연결을 설정해 주세요.');
  const sign=value=>crypto.createHmac('sha256',token).update(value).digest('hex');
  const suffix=sign(edition+'\n'+path.resolve(dataDir).toLowerCase()).slice(0,32);
  return {address:process.platform==='win32'?'\\\\.\\pipe\\calendar-actions-'+suffix:path.join(require('os').tmpdir(),'calendar-actions-'+suffix+'.sock'),sign};
}
function receive(s,fn){
  let buffer='';
  s.setEncoding('utf8');
  s.setTimeout(175000,()=>s.destroy());
  function read(part){
    buffer+=part;
    if(buffer.length>128*1024)return s.destroy();
    if(!buffer.includes('\n'))return;
    s.off('data',read);
    try{fn(JSON.parse(buffer.trim()));}catch{s.destroy();}
  }
  s.on('data',read);
}
async function startLive(options){
  const handle=liveHandler(options);
  const {address,sign}=endpoint({...options,dataDir:options.store.dataDir});
  const server=net.createServer(s=>{
    const nonce=crypto.randomUUID();
    s.on('error',()=>s.destroy());
    receive(s,msg=>{
      if(typeof msg.payload!=='string'||msg.auth!==sign('request'+nonce+msg.payload))return s.destroy();
      const request=JSON.parse(msg.payload);
      handle(request).then(value=>s.end(JSON.stringify({value})+'\n'),err=>{
        const known=err instanceof CalendarError||String(err.code||'').startsWith('SCHOOL_');
        s.end(JSON.stringify({error:known?err.message:'캘린더에 반영하지 못했습니다.'})+'\n');
      });
    });
    s.write(JSON.stringify({nonce,auth:sign('host'+nonce)})+'\n');
  });
  return new Promise((resolve,reject)=>{
    server.once('close',handle.close);
    server.once('error',reject);
    server.listen(address,()=>resolve(server));
  });
}
function connectLive(options){
  const {address,sign}=endpoint(options);
  return request=>new Promise((resolve,reject)=>{
    const s=net.createConnection(address);
    const fail=()=>reject(new Error('캘린더 편집 연결을 확인해 주세요. 전송 여부가 불분명하면 다시 보내지 마세요.'));
    s.on('error',fail).on('close',fail);
    receive(s,hello=>{
      if(hello.auth!==sign('host'+hello.nonce))return s.destroy();
      const payload=JSON.stringify(request);
      receive(s,response=>{
        s.end();
        if(response.error)reject(new Error(response.error));else resolve(response.value);
      });
      s.write(JSON.stringify({payload,auth:sign('request'+hello.nonce+payload)})+'\n');
    });
  });
}
module.exports={liveTools,liveHandler,startLive,connectLive,createReplyRunner};
