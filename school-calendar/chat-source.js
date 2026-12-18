'use strict';

// Read the collector's snapshots directly. CalendarStore startup can migrate or
// create files and must never run as a side effect of searching in chat.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const NOTE = /^[a-z0-9][a-z0-9_-]{0,127}\.json$/i;
const TASK = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const text = value => typeof value === 'string' ? value : '';
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

async function directory(root) {
  if (!text(root) || !path.isAbsolute(root)) throw new Error('캘린더 폴더 경로를 확인해 주세요.');
  const stat = await fs.lstat(root);
  if (!stat.isDirectory()) throw new Error('일반 폴더만 읽을 수 있습니다.');
  return fs.realpath(root);
}

// Check the opened object too, so a link or replacement cannot silently take
// the place of a regular collector file between lstat and open.
async function jsonFile(dir, name, maxBytes) {
  const file = path.join(dir, name);
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > maxBytes) throw new Error('잘못된 캘린더 파일입니다.');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.nlink !== 1n || stat.size !== before.size) throw new Error('캘린더 파일이 변경되었습니다.');
    const data = Buffer.alloc(Number(stat.size) + 1);
    let n = 0;
    while (n < data.length) {
      const { bytesRead } = await handle.read(data, n, data.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n !== data.length - 1) throw new Error('캘린더 파일이 변경되었습니다.');
    return JSON.parse(data.toString('utf8', 0, n).replace(/^\uFEFF/, ''));
  } finally {
    await handle.close();
  }
}

function validName(name) {
  return !!text(name) && !reserved.test(name) && !/[<>:"/\\|?*\x00-\x1f]|[ .]$/.test(name);
}

// Metadata only. The consumer must check real paths and file type at open
// time. Never touch attachment contents or fall back to originalPath here.
function storedPath(root, item) {
  const raw = text(item.path);
  if (!validName(item.name) || !raw || /^[\\/]{2}/.test(raw) ||
      raw.split(/[\\/]/).includes('..') || /^[a-z]:(?![\\/])/i.test(raw)) return '';
  const absolute = path.resolve(root, raw);
  const relative = path.relative(root, absolute);
  if (!relative || path.isAbsolute(relative) || !relative.split(path.sep).every(validName)) return '';
  return absolute;
}

function normalizeNote(raw, id, inbox) {
  if (raw?.id !== id || raw.verified !== true || raw.placeholder === true ||
      typeof raw.title !== 'string' || typeof raw.body !== 'string') return null;
  const root = path.join(inbox, 'files', id);
  const attachments = (Array.isArray(raw.saved) ? raw.saved : [])
    .filter(item => text(item?.name))
    .map(item => ({ name: item.name, path: storedPath(root, item),
      ...(Number.isSafeInteger(item.size) && item.size >= 0 && { size:item.size }),
      ...(Number.isFinite(item.mtimeMs) && { mtimeMs:item.mtimeMs }),
      ...(/^[0-9a-f]{64}$/i.test(item.sha256) && { sha256:item.sha256 }) }));
  const names = new Set(attachments.map(item => item.name));
  for (const name of Array.isArray(raw.files) ? raw.files : [raw.files]) {
    if (!text(name) || names.has(name)) continue;
    names.add(name);
    attachments.push({ name, path: '' });
  }
  const count = Number.isSafeInteger(raw.attachCount) && raw.attachCount >= 0 ? raw.attachCount : attachments.length;
  const note = { id, title: raw.title, body: raw.body, verified: true, attachCount: count,
    sender: text(raw.sender), datetime: text(raw.datetime), recipients: text(raw.recipients), attachments };
  if (raw.source === 'goe') {
    note.source = 'goe';
    note.goeAttachments = { count, status: text(raw.attachStatus) || (count ? 'not-requested' : 'none') };
  }
  return note;
}

async function taskCandidates(dataDir) {
  try {
    const saved = await jsonFile(await directory(dataDir), 'tasks.json', 128 * 1024 * 1024);
    const tasks = Array.isArray(saved) ? saved : saved?.version === 1 ? saved.tasks : null;
    if (!Array.isArray(tasks)) throw new Error();
    return tasks.filter(task => TASK.test(text(task?.id)) && !task.chatSource && !task.candidate &&
      (task.noteId == null || task.noteId === '' || (typeof task.noteId === 'string' && NOTE.test(task.noteId+'.json') && !reserved.test(task.noteId))));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error('캘린더 업무 목록을 확인해 주세요.');
  }
}

async function linkedTasks(dataDir, ids) {
  return (await taskCandidates(dataDir)).filter(task=>!task.noteId || ids.has(task.noteId));
}

// Match against tasks first, but never expose a linked hit without a fresh,
// verified collector snapshot. Count offsets only after that check.
async function searchTaskRows({inboxDir,dataDir}, matches, needed) {
  const candidates = (await taskCandidates(dataDir)).filter(matches);
  const valid = new Set(), seen = new Set(), rows = [];
  for (let i=0; i<candidates.length && rows.length<needed;) {
    const batch = candidates.slice(i,i+Math.min(16,needed-rows.length));
    i += batch.length;
    const selectedNotes = [];
    for (const {noteId} of batch) {
      if (!noteId || seen.has(noteId)) continue;
      selectedNotes.push(noteId);
      seen.add(noteId);
    }
    if (selectedNotes.length) {
      const {notes} = await loadChatSource({inboxDir,selectedNotes,includeTasks:false});
      for (const note of notes) valid.add(note.id);
    }
    for (const task of batch) if (!task.noteId || valid.has(task.noteId)) rows.push(task);
  }
  return rows;
}

// The short-lived index only narrows search candidates. Reopen each visible
// match before returning its data. Detail and mutation calls always bypass it.
function createSearchCache() {
  let entry;
  function clear() {
    const previous=entry;
    entry=undefined;
    previous?.watcher.close();
    clearTimeout(previous?.timer);
  }
  function begin(dir) {
    clear();
    const current={dir};
    const changed=()=>{ if(entry===current)clear(); };
    try {
      current.watcher=require('node:fs').watch(dir,{persistent:false},changed);
      current.watcher.on('error',changed);
    } catch { return; }
    entry=current;
    current.timer=setTimeout(changed,30000).unref();
    return rows=>{
      if(entry!==current)return;
      let chars=0;
      for(const row of rows){
        chars+=row.title.length+row.body.length+row.attachments.length*256;
        if(chars>12000000){clear();return;}
      }
      current.rows=rows;
    };
  }
  return {clear,begin,read:dir=>entry?.dir===dir?entry.rows:null};
}

async function loadChatSource({ inboxDir, dataDir, noteId, selectedNotes, includeTasks = true, searchCache, manualOnly }) {
  if(manualOnly)return {notes:[],tasks:await linkedTasks(dataDir,new Set())};
  let save;
  let inbox, dir, files;
  try {
    inbox = await directory(inboxDir);
    dir = await directory(path.join(inbox, 'notes'));
    if (path.relative(inbox, dir) !== 'notes') throw new Error();
    if (noteId !== undefined || selectedNotes) {
      files = (selectedNotes || [noteId]).map(id=>{
        const name = id + '.json';
        if (!NOTE.test(name) || reserved.test(name)) throw new Error();
        return {name};
      });
    } else {
      const cached=searchCache?.read(dir);
      if(cached){
        const tasks=includeTasks?await linkedTasks(dataDir,new Set(cached.map(n=>n.id))):[];
        return {notes:cached,tasks,cached:true};
      }
      save=searchCache?.begin(dir);
      files = (await fs.readdir(dir, { withFileTypes: true })).filter(entry =>
        entry.isFile() && NOTE.test(entry.name) && !reserved.test(entry.name));
    }
  } catch {
    throw new Error('수집된 쪽지 폴더를 확인해 주세요.');
  }
  const notes = [];
  for (let i = 0; i < files.length; i += 16) {
    const rows = await Promise.all(files.slice(i, i + 16).map(async ({ name }) => {
      try {
        return normalizeNote(await jsonFile(dir, name, 8 * 1024 * 1024), name.slice(0, -5), inbox);
      } catch {
        // Skip incomplete/unreadable collector snapshots without exposing paths.
        return null;
      }
    }));
    notes.push(...rows.filter(Boolean));
  }
  save?.(notes);
  const tasks = includeTasks ? await linkedTasks(dataDir, new Set(notes.map(note => note.id))) : [];
  return { notes, tasks };
}

module.exports = { loadChatSource, createSearchCache, searchTaskRows };
