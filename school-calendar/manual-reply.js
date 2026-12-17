'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { CalendarError } = require('./store');
const { createDispatch, fileSnapshot } = require('./chat-send');

const extensions = ['hwp','hwpx','docx','xlsx','pptx','pdf','txt','csv','ods','odt','odp','jpg','jpeg','png','gif','webp'];
const maxFiles=50;
const ttl=15*60*1000;
const invalid='첨부파일이 바뀌었거나 선택이 만료됐습니다. 다시 골라 주세요.';
function check(ok,msg=invalid) {
  if(!ok) throw new CalendarError(msg);
}

// A native picker grants one exact file. Never accept paths from the renderer.
async function documentPath(file) {
  check(typeof file==='string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file) &&
    path.resolve(file)===file && extensions.includes(path.extname(file).slice(1).toLowerCase()),
    '이 컴퓨터에 저장된 문서나 그림 파일을 골라 주세요.');
  let folder=path.parse(file).root;
  const parts=file.slice(folder.length).split(path.sep);
  for(const part of parts) {
    check(part && !/[<>:"/\\|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]|[ .]$/u.test(part));
    folder=path.join(folder,part);
    const info=await fs.lstat(folder);
    check(folder===file ? info.isFile() && info.nlink===1 : info.isDirectory());
  }
  check(path.relative(file,await fs.realpath(file))==='');
  return file;
}

function createManualReply({store,edition,demo,available,choose,collector,publish,sendReply,clock=Date.now}) {
  const grants=new Map();
  let running,dispatch,runner,active,grantTimer,closed=false;
  const ready=()=>!closed && !demo && edition==='brity' && !!available();
  function clean() {
    clearTimeout(grantTimer);
    const now=clock();
    let next=Infinity;
    for(const [key,g] of grants) {
      if(now>=g.expires) grants.delete(key);
      else next=Math.min(next,g.expires);
    }
    if(!closed && next!==Infinity) grantTimer=setTimeout(clean,Math.min(ttl,next-now+1)).unref();
  }
  function source(id) {
    check(ready(),'브리티에서 답장을 보내려면 PowerShell 7이 필요합니다.');
    check(typeof id==='string' && id);
    const task=store.getTask(id);
    const note=store.notes.get(task.noteId);
    check(!task.chatSource && !task.forwardedSource && !task.candidate && note?.id===task.noteId &&
      note?.verified===true && !note.placeholder && !note.goeAttachments && store.inbox.status==='ready' &&
      note.sender && note.title && note.datetime && note.body,'원문이 확인된 브리티 쪽지를 다시 열어 주세요.');
    return {revision:task.revision,noteId:note.id};
  }
  function assertCurrent(id,revision,noteId) {
    const current=source(id);
    check(current.revision===revision && current.noteId===noteId,'업무가 바뀌었습니다. 쪽지를 다시 열어 주세요.');
  }
  async function pick(id) {
    const {revision,noteId}=source(id);
    const result=await choose({title:'답장에 첨부할 파일 선택', properties:['openFile','multiSelections','dontAddToRecent'],
      filters:[{name:'문서와 그림',extensions:[...extensions]}]});
    if(result.canceled)return [];
    check(Array.isArray(result.filePaths) && result.filePaths.length<=maxFiles,'첨부는 50개까지 선택할 수 있습니다.');
    const records=[];
    for(const file of result.filePaths) {
      const snapshot=await fileSnapshot(store,{path:file},documentPath);
      records.push({...snapshot,id,noteId,token:randomUUID(),expires:clock()+ttl});
    }
    assertCurrent(id,revision,noteId);
    for(const g of records) {
      if(grants.size>=200) grants.delete(grants.keys().next().value);
      grants.set(g.token,g);
    }
    clean();
    return records.map(g=>({token:g.token,name:path.basename(g.path)}));
  }
  async function resolvePickedFile(file) {
    const g=active?.get(file);
    check(g && grants.get(g.token)===g && g.expires>clock());
    await documentPath(file);
    return g;
  }
  async function send(id,revision,body,tokens) {
    const {noteId}=source(id);
    assertCurrent(id,revision,noteId);
    check(Array.isArray(tokens) && tokens.length<=maxFiles && new Set(tokens).size===tokens.length);
    active=new Map();
    const attachments=tokens.map(token=>{
      const g=grants.get(token);
      check(g && g.id===id && g.noteId===noteId && !active.has(g.path));
      active.set(g.path,g);
      return {path:g.path};
    });
    if(!dispatch) {
      if(!sendReply) runner=require('./chat-live').createReplyRunner(collector);
      dispatch=createDispatch({store,collector,publish,clock,resolvePickedFile,sendReply:input=>{
        if(!ready())return {status:'not_sent',stage:'window'};
        return (sendReply||runner.run)(input);
      }});
    }
    const session=randomUUID();
    const preview=await dispatch({name:'preview_brity_message',session,taskId:id,revision,
      action:{kind:'reply',body,attachments}});
    assertCurrent(id,revision,noteId);
    const result=await dispatch({name:'send_brity_message',session,action:{draft_id:preview.draft_id,approved:true}});
    if(result.status!=='not_sent') for(const token of tokens) grants.delete(token);
    return result;
  }
  async function run(fn,args) {
    check(!running,'다른 답장을 처리하고 있습니다.');
    clean();
    running=Promise.resolve().then(()=>fn(...args));
    try {return await running;}
    catch(error) {
      if(error instanceof CalendarError) throw error;
      throw new CalendarError('답장을 처리하지 못했습니다. 보낸 쪽지함을 먼저 확인해 주세요.');
    } finally { running=null; active=null; }
  }
  return {
    ready,pick:id=>run(pick,[id]),send:(...args)=>run(send,args),
    close() {closed=true; clearTimeout(grantTimer); grants.clear(); dispatch?.close(); runner?.close(); return running;}
  };
}

module.exports={createManualReply};
