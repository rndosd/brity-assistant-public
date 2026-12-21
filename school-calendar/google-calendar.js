'use strict';







const fsSync = require('node:fs');
const { writeJson } = require('./store');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { sameNotice, reviewedLeader, checkable, manualLoose, normalizeDates, canRepeat, LABEL_MAX, MAX_DATES } = require('./renderer/task-model');

const SCOPES = ['https://www.googleapis.com/auth/calendar.app.created', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'openid', 'email'];
const API = 'https://www.googleapis.com/calendar/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const RULES = {
  calendars: {
    todo: { name: '학교 할 일', description: '학교 업무 캘린더 앱이 넣는 할 일입니다. 제목과 날짜 변경은 앱에도 반영됩니다.' },
    info: { name: '학교 알림', description: '학교 업무 캘린더 앱이 넣는 확인할 것입니다. 제목과 날짜 변경은 앱에도 반영됩니다.' }
  },
  color: { important: '11', done: '8' }, // 11 토마토(빨강), 8 흑연(회색)
  reminders: { deadline: [960], allDay: [360], timed: [30], info: [], done: [] }, // 분 전. 960=전날 8시, 360=전날 18시
  timedMinutes: 60,
  footer: '학교 업무 캘린더에서 보냄 · 고칠 때는 앱에서 고쳐 주세요.',
  timeZone: 'Asia/Seoul'
};

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const lastDay = entry => (entry.kind === '기간' && entry.end ? entry.end : entry.date);
function clock(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time || '');
  return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}
function plusMinutes(day, hhmm, minutes) {
  const [h, m] = hhmm.split(':').map(Number);
  const total = h * 60 + m + minutes;
  const rest = total % 1440;
  return `${addDays(day, Math.floor(total / 1440))}T${String(Math.floor(rest / 60)).padStart(2, '0')}:${String(rest % 60).padStart(2, '0')}:00`;
}
function seoulToday() {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
}

function briefTitle(entry, label) {
  let text = entry.shortLabel?.trim() || label;
  const condition = label.match(/^(.*?(?:경우만|경우에만|구매 시|오전까지|오후까지))\s/);
  if (condition && !text.includes(condition[1])) text = label;
  const chars = Array.from(text);
  if (chars.length <= 16) return text;
  return chars.slice(0,9).join('').trimEnd() + '…' + chars.slice(-6).join('').trimStart();
}

function eventBody(task, entry, legacy = false, alias) {
  const done = task.type === '할 일' && (checkable(entry) ? entry.done === true : task.done === true);
  const important = task.important === true || task.pinned === true;
  const hhmm = clock(entry.time);
  const label = entry.label || task.title;
  const timeLabel = (entry.time || '').trim();
  const showTime = timeLabel && !hhmm && !label.startsWith(timeLabel + ' ') && label !== timeLabel;
  const info = task.type === '알아 둘 것';
  const due = entry.kind === '까지';
  const mark = done ? '✓' : legacy ? '' : info ? '◇' : due ? '□' : '●';
  const brief = legacy ? label : alias || briefTitle(entry,label);
  const summary = [mark, showTime && !brief.startsWith(timeLabel+' ') ? timeLabel : '', brief].filter(Boolean).join(' ');
  const lines = [];
  if (task.title && task.title !== label) lines.push(legacy ? task.title : '업무 · ' + task.title);
  if (entry.kind === '까지') lines.push('마감일');
  if (legacy) lines.push('', RULES.footer);
  else {
    if (brief !== label && !lines.includes('업무 · ' + label)) lines.push('전체 제목 · ' + label);
    if (info) lines.unshift('확인할 것');
    if (task.dates?.length > 1 && task.title === label) lines.unshift('업무 · ' + task.title);
    if (entry.kind !== '까지') lines.push(entry.kind === '기간' ? '기간' : '일정');
    if (task.repeat) lines.push('반복 중 한 회차');
    if (task.pinned) lines.push('상시');
    if (task.important) lines.push(task.importance === 2 ? '매우 중요' : '중요');
    lines.push('', '학교 업무 캘린더 · 제목과 날짜 변경은 앱에도 반영됩니다.');
  }
  let start, end;
  if (hhmm && entry.kind !== '기간') {
    start = { dateTime: `${entry.date}T${hhmm}:00`, timeZone: RULES.timeZone };
    end = { dateTime: plusMinutes(entry.date, hhmm, RULES.timedMinutes), timeZone: RULES.timeZone };
  } else {
    start = { date: entry.date };
    end = { date: addDays(lastDay(entry), 1) };
  }
  let reminders;
  if (done) reminders = RULES.reminders.done;
  else if (task.type === '알아 둘 것') reminders = RULES.reminders.info;
  else if (start.dateTime) reminders = RULES.reminders.timed;
  else if (entry.kind === '까지') reminders = RULES.reminders.deadline;
  else reminders = RULES.reminders.allDay;
  const colorId = done ? RULES.color.done : legacy ? (important ? RULES.color.important : null) : info ? '10' : due ? '11' : '9';
  return {
    summary, description: lines.join('\n').trim(), start, end, transparency: 'transparent',
    ...(colorId && { colorId }),
    reminders: { useDefault: false, overrides: reminders.map(minutes => ({ method: 'popup', minutes })) }
  };
}

// 앱 업무 → 구글에 있어야 할 일정 목록. 숨긴 업무(없음)와 올리지 않은 대화방 후보는 뺀다.
// from은 처음 연결한 날: 그 전에 끝난 일정은 보내지 않고, 날이 지나도 이미 보낸 일정은 지우지 않는다.
function desiredEvents(tasks, from = seoulToday()) {
  return Array.from(localEvents(tasks,{ since:from, events:{} }), ([key,{which,body}]) => ({ key,which,body }));
}

const digest = body => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);

// 한 업무 안에서 날짜의 순서가 달라져도 연결을 유지한다.
function identifyDates(tasks, previous) {
  const old = new Map(previous.map(t => [t.id, t]));
  return tasks.map(task => {
    if (!task.dates?.length || (task === old.get(task.id) && task.dates.every(e => e.syncId))) return task;
    const prior = old.get(task.id)?.dates || [];
    const unused = new Set(prior.filter(e => e.syncId));
    const ids = [];
    for (const match of [
      (a,b) => a.syncId === b.syncId,
      (a,b) => a.date === b.date && a.label === b.label,
      (a,b) => a.label === b.label && a.kind === b.kind,
      (a,b) => a.date === b.date && a.kind === b.kind,
      () => task.dates.length === 1 && prior.length === 1
    ]) task.dates.forEach((entry, i) => {
      if (ids[i]) return;
      const candidates = [...unused].filter(e => match(e, entry));
      if (candidates.length === 1) {
        ids[i] = candidates[0].syncId;
        unused.delete(candidates[0]);
      }
    });
    const taken = new Set(ids.filter(Boolean));
    const dates = task.dates.map((entry, i) => {
      // 같은 구버전 백업을 여러 PC에서 열어도 첫 연결 번호는 같다.
      const legacy = task === old.get(task.id) && !entry.syncId;
      const id = ids[i] || (entry.syncId && !taken.has(entry.syncId) ? entry.syncId :
        legacy ? digest(['legacy-date',task.id,i]) : crypto.randomUUID());
      taken.add(id);
      return id === entry.syncId ? entry : { ...entry, syncId:id };
    });
    return dates.every((e,i) => e === task.dates[i]) ? task : { ...task, dates };
  });
}

const WORK_MARK = '[school-calendar/work/v1]';
const ARCHIVE_MARK = '[school-calendar/archive/v1]';
const WORK_DESCRIPTION = '학교 업무 캘린더 · 제목과 날짜를 앱과 동기화합니다.\n' + WORK_MARK;
const calendarPath = id => '/calendars/' + encodeURIComponent(id);
const eventPath = state => calendarPath(state.calendars.work) + '/events';
function legacyType(c) {
  return Object.keys(RULES.calendars).find(which => {
    const spec = RULES.calendars[which];
    return c.summary === spec.name && (c.description === spec.description ||
      c.description === spec.description.replace('제목과 날짜 변경은 앱에도 반영됩니다.','고칠 때는 앱에서 고쳐 주세요.'));
  });
}
const copyId = (calendar,id) => crypto.createHash('sha256').update('school-work/v1:' + calendar + ':' + id).digest('hex');
function notCopyable(e) {
  return compact(e).unsupported || e.attachments?.length || e.conferenceData || e.gadget || e.privateCopy;
}
function copyFields(event,which,id) {
  const data = {id};
  for (const name of ['summary','description','start','end','location','colorId','reminders','transparency',
    'visibility','source','status','endTimeUnspecified','extendedProperties']) {
    if (event[name] != null) data[name] = event[name];
  }
  const extras = event.extendedProperties;
  data.extendedProperties = { ...extras, private:{ ...extras?.private, schoolKind:which, schoolOrigin:id } };
  return data;
}
function sameCopy(original,copy,id,which) {
  if (!copy || copy.id !== id || copy.status === 'cancelled' || copy.extendedProperties?.private?.schoolOrigin !== id ||
      copy.extendedProperties.private.schoolKind !== which || !same(signature(original),signature(copy))) return false;
  return ['description','location','colorId','visibility','transparency'].every(f => (original[f] || '') === (copy[f] || '')) &&
    original.extendedProperties?.private?.schoolCalendarKey === copy.extendedProperties.private.schoolCalendarKey &&
    same(original.reminders,copy.reminders);
}

const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const timeFields = event => [event.start, event.end].map(v => v.date || new Date(v.timeZone === 'Asia/Seoul' && v.dateTime.length === 19 ? v.dateTime+'+09:00' : v.dateTime).toISOString());
const signature = event => ({ summary:event.summary || '', when:timeFields(event) });
const stamp = (task, entry) => digest([task.type, task.title, entry, task.done, task.pinned, task.important]);
function importedTaskId(calendar, eventId) {
  return crypto.createHash('sha256').update(calendar + ':' + eventId).digest('hex')
    .slice(0,32).replace(/^(........)(....)(....)(....)(.*)$/,'$1-$2-$3-$4-$5');
}
const remoteKey = id => 'work:' + id;
function compact(event) {
  const { id, etag, start, end, summary, colorId } = event;
  const metadata = event.extendedProperties?.private || {};
  return { id, etag, start, end, summary, colorId, sourceKey:metadata.schoolCalendarKey,
    kind:metadata.schoolDate || (event.description?.split(/\r?\n/).includes('마감일') ? '까지' : '그날'),
    done:metadata.schoolDone === '1' || (!!metadata.schoolCalendarKey && event.summary?.startsWith('✓ ') && event.colorId === RULES.color.done),
    which:metadata.schoolKind === 'info' ? 'info' : 'todo', descriptionHash:digest(event.description || ''),
    unsupported: !!(event.locked || event.recurrence || event.recurringEventId || event.attendees?.length ||
      event.eventType && event.eventType !== 'default' || !start || !end) };
}

function seoul(value) {
  return new Date(Date.parse(value.length === 19 ? value+'+09:00' : value) + 9 * 3600e3).toISOString();
}
function readDate(remote, old = {}) {
  const { start, end } = remote;
  const date = start.date || seoul(start.dateTime).slice(0,10);
  const last = end.date ? addDays(end.date,-1) : seoul(end.dateTime).slice(0,10);
  const span = !!start.date && last > date;
  const kind = span ? '기간' : (old.kind || remote.kind) === '까지' ? '까지' : '그날';
  const entry = { ...old, date, kind };
  delete entry.end;
  if (span) entry.end = last;
  if (start.dateTime) entry.time = seoul(start.dateTime).slice(11,16);
  else if (clock(old.time)) delete entry.time;
  if (entry.time !== old.time) {
    delete entry.timeSource;
    delete entry.timeQuote;
    delete entry.timeSuggest;
  }
  if (entry.received && entry.date !== old.date) delete entry.received;
  return entry;
}

function applyRemote(task, entry, remote, fields) {
  let next = { ...task, revision:task.revision + 1, autoPending:false };
  const dates = task.dates.filter(e => e.syncId !== entry.syncId);
  if (remote) {
    const changed = fields.when ? readDate(remote, entry) : { ...entry };
    if (fields.summary) {
      let title = (remote.summary || '').trim();
      title = title.replace(/^[✓□◇●]\s+/, '');
      if (entry.time && !clock(entry.time) && title.startsWith(entry.time+' ')) title = title.slice(entry.time.length+1);
      if (!title || title.length > LABEL_MAX || /[\x00-\x1f]/.test(title)) return null;
      if (task.dates.length <= 1 && task.title === entry.label && briefTitle(entry,entry.label) === entry.label && !fields.abbreviated) next.title = title;
      changed.label = title;
      delete changed.shortLabel;
      delete changed.shortScope;
    }
    if (changed.kind === '기간' && (entry.done || entry.kind === '까지')) return null;
    dates.push(changed);
    if (normalizeDates(dates,next.title,true).length !== dates.length) return null;
  } else if (!dates.length) next.done = !!entry.done;
  next.dates = dates.sort((a,b) => a.date.localeCompare(b.date));
  if (task.repeat) next.repeat = remote && canRepeat(next) ? { ...task.repeat, edited:true } : undefined;
  return next;
}

function localEvents(tasks, state, importing) {
  const out = new Map();
  for (const task of tasks) {
    if (task.candidate || !['할 일','알아 둘 것'].includes(task.type)) continue;
    const which = task.type === '할 일' ? 'todo' : 'info';
    for (const [i,entry] of (task.dates || []).entries()) {
      if (!entry?.date || manualLoose(task,entry)) continue;
      const key = task.id + ':' + (entry.syncId || i);
      if (lastDay(entry) < state.since && !state.events[key] && !state.events[task.id + ':' + i] && !importing?.has(key)) continue;
      const alias = state.displayTitles?.[key];
      const body = { ...eventBody(task,entry,false,alias?.source === digest(entry.label) ? alias?.title : undefined), extendedProperties:{ private:{ schoolCalendarKey:key, schoolKind:which, schoolDate:entry.kind, schoolDone:entry.done ? '1' : '0' } } };
      out.set(key, { task, entry, which, body, hash:stamp(task,entry) });
    }
  }
  const byTask=new Map([...out].map(([key,item])=>[item.task.id,key]));
  for(const item of out.values()){
    const id=reviewedLeader(item.task);
    if(!id || id===item.task.id) continue;
    const key=byTask.get(id), head=out.get(key);
    if (head && reviewedLeader(head.task)===id && !!head.entry.done===!!item.entry.done &&
        same(timeFields(head.body),timeFields(item.body))) item.representedBy=key;
  }
  return out;
}

// 새 쪽지의 한 날짜가 앱에서 이미 한 줄로 보이면 대표만 등록한다.
// 먼저 동기화한 일정은 ID를 유지하고, 묶음이 풀린 새 업무는 다음 동기화에서 등록한다.
function pendingNotices(local, events, store) {
  const selected=[], byDate=new Map();
  const view=item=>{
    if(!item.task.noteId || item.task.dates?.length!==1 || item.task.noticeGroup ||
       item.task.forwardedSource || store?.notes?.get(item.task.noteId)?.verified!==true ||
       typeof store.taskView!=='function') return null;
    return store.taskView(item.task);
  };
  const remaining=[...local].filter(([k,it])=>!events[k] && !it.representedBy);
  if (!remaining.length) return selected;
  const dates=new Set(remaining.map(([,it])=>it.entry.date));
  function remember(item,task) {
    if (!task) return;
    const date=item.entry.date;
    if (!byDate.has(date)) byDate.set(date,[]);
    byDate.get(date).push({entry:item.entry,task});
  }
  for(const [k,it] of local) {
    const rec=events[k];
    if (rec && !rec.gone && !rec.pending && rec.hash===it.hash && dates.has(it.entry.date))
      remember(it,view(it));
  }
  const candidates=remaining.map(([k,it])=>({k,it,task:view(it)}));
  candidates.sort((a,b)=>(b.task?.datetime || '').localeCompare(a.task?.datetime || ''));
  for(const {k,it,task} of candidates){
    if (task && byDate.get(it.entry.date)?.some(other=>sameNotice(it.entry,other.entry,task,other.task))) continue;
    selected.push([k,it]);
    remember(it,task);
  }
  return selected;
}

// 재설치·복원 후 처음 읽은 기존 일정은 날짜가 지났어도 다시 연결한다.
function relinkEvents(tasks,state) {
  const {events,cache}=state;
  const claimed = new Set(Object.values(events).map(r => r.id));
  const unclaimed = Object.values(cache).filter(remote => !claimed.has(remote.id));
  if (!unclaimed.length) return false;
  const unmatched = localEvents(tasks,{ ...state,since:'' });
  const byTaskId = new Map(), byEventId = new Map();
  for (const [key,item] of unmatched) {
    if (events[key]) { unmatched.delete(key); continue; }
    if (!byTaskId.has(item.task.id)) byTaskId.set(item.task.id,[]);
    byTaskId.get(item.task.id).push(key);
    byEventId.set(copyId(state.calendars.work,'event:' + key),key);
  }
  // 앱이 만든 일정은 날짜 식별자 또는 구글 일정 ID로, 구글에서 시작한 일정은 업무 ID로 찾는다.
  let changed = false;
  for (const remote of unclaimed) {
    let key = remote.sourceKey;
    if (!unmatched.has(key)) {
      const imported = byTaskId.get(importedTaskId(state.calendars.work,remote.id));
      key = byEventId.get(remote.id) ?? (imported?.length === 1 ? imported[0] : key);
    }
    if (typeof key !== 'string' || !key) continue;
    if (!unmatched.has(key)) {
      if (remote.unsupported) continue;
      const related = (byTaskId.get(key.split(':')[0]) || []).filter(k => unmatched.has(k));
      const exact = related.filter(k => same(signature(unmatched.get(k).body),signature(remote)));
      if (exact.length === 1) key = exact[0];
      else if (related.length === 1 && unmatched.get(related[0]).task.dates.length === 1) key = related[0];
      else continue;
    }
    const item = unmatched.get(key);
    // 기준값이 없는 서로 다른 사본은 어느 쪽도 덮어쓰지 않는다.
    events[key] = !remote.unsupported && same(signature(item.body),signature(remote)) && item.which === remote.which
      ? snapshot(item,remote) : { which:remote.which, id:remote.id };
    unmatched.delete(key);
    changed = true;
  }
  return changed;
}

function snapshot(local, remote) {
  return { which:local.which, id:remote.id, hash:local.hash, etag:remote.etag,
    local:signature(local.body), remote:signature(remote), descriptionHash:digest(local.body.description),
    color:local.body.colorId || null, reminders:digest(local.body.reminders) };
}
function caption(event) {
  if (!event) return '삭제됨';
  const date = readDate(event);
  return [date.date, date.end && '– ' + date.end, date.time, event.summary].filter(Boolean).join(' ');
}

class GoogleCalendarSync {
  constructor({ dataDir, clientFile, protect, unprotect, openExternal, getTasks, store, onChange, fetchImpl = fetch }) {
    this.file = path.join(dataDir, 'google-calendar.json');
    this.clientFile = clientFile;
    this.protect = protect;
    this.unprotect = unprotect;
    this.openExternal = openExternal;
    this.getTasks = getTasks;
    this.store = store;
    if (store) store.guardBackupRestore = restore => this.guardBackupRestore(restore);
    this.onChange = onChange || (() => {});
    this.fetch = fetchImpl;
    this.state = { connected: false, email: null, token: null, calendars: {}, events: {}, lastSync: null, error: null };
    this.timer = null;
    this.running = null;
    this.again = false;
    this.connecting = null;
    this.disconnecting = null;
    this.access = null;
    try { this.state = { ...this.state, ...JSON.parse(fsSync.readFileSync(this.file, 'utf8')) }; } catch {}
  }

  client() {
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.clientFile, 'utf8'));
      const c = raw.installed || raw;
      return c.client_id ? c : null;
    } catch { return null; }
  }

  view() {
    return {
      available: !!this.client(), needConsent:!!this.state.needConsent, hidePending:this.state.hidePending || 0,
      connected: this.state.connected,
      email: this.state.email,
      lastSync: this.state.lastSync,
      conflicts: this.state.connected ? this.state.conflicts || [] : [], skipped:this.state.skipped || 0,
      error: this.state.error,
      busy: !!this.running || !!this.connecting || !!this.disconnecting,
      counts: { events: Object.values(this.state.events || {}).filter(rec => !rec.gone).length }
    };
  }

  async save() {
    await writeJson(this.file,this.state);
  }

  // 동기화도 store.serialize를 사용한다. 저장 잠금을 잡기 전에 진행 중인 작업을 마친다.
  async guardBackupRestore(restore) {
    if (this.restoring || this.connecting || this.disconnecting) throw new Error('진행 중인 작업이 끝나면 다시 복원해 주세요.');
    this.restoring = true;
    clearTimeout(this.timer);
    try {
      await this.running;
      return await restore(async () => {
        // 백업에 없는 업무는 삭제 명령이 아니다. 계정과 달력은 유지하고 새로 대조한다.
        if (!this.state.calendars.work && !Object.keys(this.state.events).length) return;
        const next = { ...this.state,events:{},cache:{},tokens:{},conflicts:[],lastSync:null,skipped:0 };
        await writeJson(this.file,next);
        this.state = next;
        this.checkedWork = null;
      });
    } finally {
      this.restoring = false;
      this.schedule();
    }
  }

  // ---- 연결 ----
  connect() {
    if (this.restoring) return Promise.reject(new Error('백업을 복원하고 있습니다.'));
    if (this.disconnecting) return Promise.reject(new Error('연결을 끊는 중입니다.'));
    if (this.connecting) return this.connecting;
    if (this.running) return Promise.reject(new Error('동기화가 끝나면 다시 연결해 주세요.'));
    this.connecting = this.authorize().finally(() => { this.connecting = null; this.onChange(); });
    this.onChange();
    return this.connecting;
  }

  async authorize() {
    const c = this.client();
    if (!c) throw new Error('이 판에는 구글 캘린더 연결이 준비되지 않았습니다.');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const stateValue = crypto.randomBytes(16).toString('hex');
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const redirect = `http://127.0.0.1:${server.address().port}`;
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: c.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '),
      code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', state: stateValue
    });
    const code = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('5분 안에 허용하지 않아 연결을 멈췄습니다.')), 5 * 60e3);
      server.on('request', (req, res) => {
        const q = new URL(req.url, redirect).searchParams;
        if (!q.has('code') && !q.has('error')) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(q.get('code') ? '<meta charset="utf-8"><p style="font:16px sans-serif">구글 캘린더에 연결했습니다. 이 창은 닫고 캘린더 앱으로 돌아가세요.</p>'
          : '<meta charset="utf-8"><p style="font:16px sans-serif">연결하지 않았습니다. 캘린더 앱으로 돌아가세요.</p>');
        clearTimeout(timer);
        if (q.get('state') !== stateValue) reject(new Error('연결 확인 값이 맞지 않습니다. 다시 연결해 주세요.'));
        else if (q.get('error')) reject(new Error(q.get('error') === 'access_denied'
          ? '구글 계정 연결이 허용되지 않았습니다. 학교 계정이라면 관리자에게 외부 앱 연결이 가능한지 확인해 주세요.' : `구글이 연결을 거절했습니다(${q.get('error')}).`));
        else resolve(q.get('code'));
      });
    });
    try {
      await this.openExternal(url);
      const token = await this.tokenRequest({
        client_id: c.client_id, ...(c.client_secret && { client_secret: c.client_secret }),
        code: await code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirect
      });
      if (!token.refresh_token) throw new Error('구글이 오래 쓰는 열쇠를 주지 않았습니다. 다시 연결해 주세요.');
      let email = null;
      try { email = JSON.parse(Buffer.from(token.id_token.split('.')[1], 'base64url').toString()).email || null; } catch {}
      const sameAccount = this.state.email && email && this.state.email === email;
      this.checkedWork = null;
      this.state = {
        ...this.state, connected: true, email, error: null, needConsent:false,
        token: this.protect(JSON.stringify({ refresh_token: token.refresh_token })),
        ...(sameAccount ? {} : { calendars: {}, events: {}, cache:{}, tokens:{}, conflicts:[], skipped:0, creatingWork:false, since: seoulToday() })
      };
      this.access = { token: token.access_token, until: Date.now() + (token.expires_in - 60) * 1000 };
      await this.save();
    } finally {
      server.close();
    }
    this.schedule(0);
  }

  disconnect(options) {
    if (this.restoring) return Promise.reject(new Error('백업을 복원하고 있습니다.'));
    if (this.disconnecting) return this.disconnecting;
    this.disconnecting = this.finishDisconnect(options).finally(() => { this.disconnecting = null; this.onChange(); });
    this.onChange();
    return this.disconnecting;
  }

  async finishDisconnect({ removeCalendars = false } = {}) {
    clearTimeout(this.timer);
    await this.running?.catch(() => {});
    clearTimeout(this.timer);
    if (removeCalendars && this.state.connected) {
      if (!this.state.calendars.work) throw new Error('기존 달력은 통합 전이라 지우지 않았습니다.');
      for (const id of [this.state.calendars.work]) {
        try {
          await this.api('DELETE', `/calendars/${encodeURIComponent(id)}`);
        } catch (error) {
          if (error.status !== 404 && error.status !== 410) {
            throw new Error('구글의 학교 캘린더를 모두 지우지 못했습니다. 연결을 유지했으니 다시 시도해 주세요.');
          }
        }
      }
    }
    // 구글에서 권한 자체를 취소하면 같은 계정의 다른 PC까지 끊어질 수 있다.
    if (removeCalendars) try {
      const refresh = JSON.parse(this.unprotect(this.state.token)).refresh_token;
      await this.fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(refresh)}`, { method: 'POST' }).catch(() => {});
    } catch {}
    this.checkedWork = null;
    this.access = null;
    this.state = removeCalendars
      ? { connected: false, email: null, token: null, calendars: {}, events: {}, lastSync: null, error: null }
      : { ...this.state, connected: false, token: null, lastSync: null, error: null };
    await this.save();
  }

  async tokenRequest(body) {
    const res = await this.fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error === 'invalid_grant' ? '구글 연결이 끝났습니다. 다시 연결해 주세요.' : `구글 연결 오류(${data.error || res.status})`);
      error.expired = data.error === 'invalid_grant';
      throw error;
    }
    return data;
  }

  async accessToken() {
    if (this.access && Date.now() < this.access.until) return this.access.token;
    const c = this.client();
    let refresh;
    try { refresh = JSON.parse(this.unprotect(this.state.token)).refresh_token; } catch {
      const error = new Error('구글 연결 정보를 읽지 못했습니다. 다시 연결해 주세요.');
      error.expired = true;
      throw error;
    }
    const token = await this.tokenRequest({ client_id: c.client_id, ...(c.client_secret && { client_secret: c.client_secret }), refresh_token: refresh, grant_type: 'refresh_token' });
    this.access = { token: token.access_token, until: Date.now() + (token.expires_in - 60) * 1000 };
    return this.access.token;
  }

  async api(method, url, body, etag) {
    if (url.includes('/events/') && ['PATCH','DELETE'].includes(method) && !etag)
      throw new Error('구글 일정 버전을 확인하지 못했습니다.');
    for (let attempt = 0; ; attempt++) {
      let res;
      try { res = await this.fetch(API + url, {
        method,
        headers: { ...(etag && { 'If-Match':etag }), Authorization: `Bearer ${await this.accessToken()}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20000)
      }); } catch (e) {
        if (method !== 'GET' || attempt >= 2) throw e;
        await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
        continue;
      }
      if (!(method === 'POST' && url === '/calendars') && (res.status === 429 || res.status >= 500) && attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
        continue;
      }
      if (res.status === 401 && attempt === 0) { this.access = null; continue; }
      if (res.status === 204) return null;
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const error = new Error(`구글 캘린더 오류(${res.status})`);
        error.status = res.status;
        throw error;
      }
      return data;
    }
  }

  // ---- 동기화 ----
  schedule(delay = 5000) {
    if (this.restoring || this.disconnecting || !this.state.connected || this.state.needConsent || !this.client()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync().catch(() => {}), delay);
    this.timer.unref?.();
  }

  sync(decision) {
    if (this.restoring || this.connecting || this.disconnecting || !this.state.connected) return Promise.resolve();
    if (this.running) {
      if (decision) return this.running.then(() => this.sync(decision));
      this.again = true;
      return this.running;
    }
    clearTimeout(this.timer);
    this.decision = decision;
    this.running = this.push().then(async () => {
      this.state.error = null;
      this.state.lastSync = new Date().toISOString();
    }, async error => {
      this.state.error = error.message || '구글 캘린더에 보내지 못했습니다.';
      if (error.expired) { this.state.connected = false; this.access = null; }
      this.retry = [409,410,412].includes(error.status) ? 5000 : 120000;
    }).finally(async () => {
      await this.save().catch(() => { this.state.error = '동기화 기록을 저장하지 못했습니다.'; });
      this.running = null;
      this.decision = null;
      this.onChange();
      this.schedule(this.again ? 1000 : this.retry || 120000);
      this.again = false;
      this.retry = null;
    });
    this.onChange();
    return this.running;
  }

  async ownedCalendars() {
    const result = [];
    let page;
    do {
      const q = new URLSearchParams({ showHidden:'true', maxResults:'250',
        fields:'nextPageToken,items(id,summary,description,accessRole,primary,hidden,selected,deleted)' });
      if (page) q.set('pageToken',page);
      let data;
      try { data = await this.api('GET','/users/me/calendarList?' + q); }
      catch (e) {
        if (e.status !== 403) throw e;
        this.state.needConsent = true;
        throw new Error('기존 업무 달력을 찾으려면 구글 계정을 다시 연결하고 캘린더 목록 읽기를 허용해 주세요.');
      }
      if (!Array.isArray(data?.items)) throw new Error('구글 캘린더 목록을 확인하지 못했습니다.');
      result.push(...data.items.filter(c => c.id && !c.primary && !c.deleted && c.accessRole === 'owner'));
      page = data.nextPageToken;
    } while (page);
    this.state.needConsent = false;
    return result;
  }

  async hideOriginal(id) {
    try {
      await this.api('PATCH','/users/me/calendarList/' + encodeURIComponent(id),{hidden:true,selected:false});
    } catch (error) {
      if (![401,403].includes(error.status)) throw error;
      // 일부 계정은 앱이 만든 달력도 목록 표시 변경은 거부한다.
      // 원본을 삭제하거나 목록 전체에 대한 쓰기 권한을 요구하지 않는다.
      this.state.hidePending = (this.state.hidePending || 0) + 1;
    }
  }

  async chooseWork(marked) {
    if (marked.length < 2) return marked[0];
    // 두 PC가 동시에 첫 달력을 만들면 비어 있는 여분만 보관한다.
    const candidates = [];
    for (const c of marked.sort((a,b) => a.id.localeCompare(b.id))) {
      const cal = await this.api('GET',calendarPath(c.id));
      if (cal.description !== WORK_DESCRIPTION || !cal.etag)
        throw new Error('업무 달력 표시를 확인할 수 없습니다.');
      const {items} = await this.readCalendar(c.id);
      candidates.push({cal, empty:!items.length});
    }
    const active = candidates.filter(c => !c.empty);
    if (active.length > 1) throw new Error('일정이 있는 업무 달력이 여러 개라 자동 통합을 보류했습니다.');
    const target = active[0]?.cal || candidates[0].cal;
    for (const {cal} of candidates) {
      if (cal.id === target.id) continue;
      if ((await this.readCalendar(cal.id)).items.length) throw new Error('사용 중인 업무 달력은 숨기지 않았습니다.');
      try {
        await this.api('PATCH',calendarPath(cal.id),{description:ARCHIVE_MARK + ' 빈 달력'},cal.etag);
      } catch (e) {
        if (e.status !== 412 || !(await this.api('GET',calendarPath(cal.id))).description?.startsWith(ARCHIVE_MARK)) throw e;
      }
      await this.hideOriginal(cal.id);
    }
    return target;
  }

  async ensureCalendars() {
    const state = this.state;
    if (state.calendars.work && this.checkedWork === state.calendars.work) return;
    const list = await this.ownedCalendars();
    state.hidePending = list.filter(c => !c.hidden && c.description?.startsWith(ARCHIVE_MARK)).length;
    const known = Object.values(state.calendars);
    const marked = list.filter(c => c.description?.includes(WORK_MARK));
    const legacy = list.filter(c => !c.description?.includes(ARCHIVE_MARK) &&
      !marked.includes(c) && (known.includes(c.id) || legacyType(c) || Object.values(RULES.calendars).some(s => s.name === c.summary)));
    if (known.some(id => !list.some(c => c.id === id))) {
      throw new Error('기존 달력을 찾지 못해 새로 만들지 않았습니다. 구글에서 연결 계정과 휴지통을 확인해 주세요.');
    }
    let target = await this.chooseWork(marked);
    if (!target && (state.calendars.work || list.some(c => c.description?.includes(ARCHIVE_MARK) || c.summary === '업무'))) {
      throw new Error('기존 업무 달력을 구분하지 못해 새로 만들지 않았습니다. 구글에서 달력 이름과 설명을 확인해 주세요.');
    }
    if (target && state.calendars.work && target.id !== state.calendars.work)
      throw new Error('연결했던 업무 달력이 달라 동기화를 보류했습니다.');
    // 목록 읽기와 별개로 앱이 만든 달력에만 허용되는 접근을 먼저 검증한다.
    const sources = [];
    for (const c of legacy.sort((a,b) => a.id.localeCompare(b.id))) {
      const cal = await this.api('GET',calendarPath(c.id));
      if (cal.id !== c.id) throw new Error('기존 달력의 종류를 확인할 수 없습니다.');
      const {items} = await this.readCalendar(c.id);
      const live = items.filter(e => e.status !== 'cancelled');
      const which = legacyType(cal) || ['todo','info'].find(k => state.calendars[k] === c.id) ||
        (live.length && live.every(e => e.description?.endsWith(RULES.footer)) &&
         Object.keys(RULES.calendars).find(k => RULES.calendars[k].name === cal.summary));
      if (!which) throw new Error('같은 이름의 기존 달력을 확인할 수 없어 통합을 보류했습니다.');
      sources.push({cal,which,items:live});
    }
    const primary = sources.filter(s => s.which === 'todo').sort((a,b) => b.items.length-a.items.length)[0];
    if (sources.some(source => (target || source !== primary) && source.items.some(notCopyable))) throw new Error('반복·초대·첨부 일정이 있어 원본을 옮기지 않았습니다.');
    const spec = {summary:'업무',description:WORK_DESCRIPTION};
    if (target) {
      const cal = await this.api('GET',calendarPath(target.id));
      if (cal.id !== target.id || !cal.description?.includes(WORK_MARK)) throw new Error('업무 달력 표시를 확인할 수 없습니다.');
    } else {
      // 가장 많이 쓰인 기존 할 일 달력을 그대로 사용한다. 동일한 개수일 때도 PC마다 같은 순서다.
      if (primary) {
        if (!primary.cal.etag) throw new Error('기존 달력의 버전을 확인할 수 없습니다.');
        target = await this.api('PATCH',calendarPath(primary.cal.id),spec,primary.cal.etag);
      } else {
        if (state.creatingWork) throw new Error('이전에 만든 업무 달력을 아직 찾지 못했습니다. 잠시 후 다시 동기화해 주세요.');
        state.creatingWork = true;
        await this.save();
        try { target = await this.api('POST','/calendars',{...spec,timeZone:RULES.timeZone}); }
        catch (e) {
          if (e.status >= 400 && e.status < 500 && e.status !== 408) delete state.creatingWork;
          throw e;
        }
      }
      const verified = (await this.ownedCalendars()).filter(c => c.description?.includes(WORK_MARK));
      if (verified.length > 1) target = await this.chooseWork(verified);
      if (!target?.id || !verified.some(c => c.id === target.id))
        throw new Error('업무 달력을 확인하는 중입니다. 새 달력을 더 만들지 않고 다시 확인합니다.');
    }
    delete state.creatingWork;
    for (const s of sources) {
      if (s.cal.id !== target.id) await this.copyCalendar(s,target.id);
    }
    if (!state.calendars.work) {
      // 다른 PC가 먼저 이전을 마친 경우에도 같은 원본에서 같은 ID를 계산한다.
      for (const rec of Object.values(state.events)) {
        const original = state.calendars[rec.which];
        if (original && original !== target.id) rec.id = copyId(original,rec.id);
      }
      state.cache = {};
      state.tokens = {};
      state.calendars = { work:target.id };
      state.conflicts = [];
    }
    await this.save();
    this.checkedWork = target.id;
  }

  async copyCalendar({cal,which,items},targetId) {
    if (!cal.etag || items.some(notCopyable))
      throw new Error('이전할 수 없는 반복·초대·첨부 일정이 있어 기존 달력을 그대로 두었습니다.');
    const dest = calendarPath(targetId) + '/events';
    const copied = new Map();
    for (const event of items) {
      const id = copyId(cal.id,event.id);
      const data = copyFields(event,which,id);
      let made;
      try { made = await this.api('POST',dest,data); }
      catch (e) {
        if (e.status !== 409) throw e;
        made = await this.api('GET',dest + '/' + id);
      }
      if (!sameCopy(event,made,id,which)) throw new Error('이미 옮긴 일정이 달라 원본 달력을 유지합니다.');
      copied.set(id,event);
    }
    const check = await this.readCalendar(targetId);
    const receipt = new Map(check.items.map(e => [e.id,e]));
    const current = (await this.readCalendar(cal.id)).items.filter(e => e.status !== 'cancelled');
    const versions = new Map(items.map(e => [e.id,e.etag]));
    if (current.length !== items.length || current.some(e => versions.get(e.id) !== e.etag) ||
        [...copied].some(([id,e]) => !sameCopy(e,receipt.get(id),id,which)))
      throw new Error('이전 중 일정이 달라져 기존 달력을 숨기지 않았습니다.');
    // 원본은 삭제하지 않는다. 중단되면 동일한 ID로 검증부터 다시 진행한다.
    await this.hideOriginal(cal.id);
    await this.api('PATCH',calendarPath(cal.id),{ description:ARCHIVE_MARK + ' ' + cal.description },cal.etag);
  }

  async readCalendar(calendarId, token) {
    const items = [];
    let page;
    do {
      const query = new URLSearchParams({ showDeleted:'true', maxResults:'2500' });
      if (token) query.set('syncToken',token);
      if (page) query.set('pageToken',page);
      let data;
      try { data = await this.api('GET', calendarPath(calendarId) + '/events?' + query); }
      catch (e) {
        if (token && e.status === 410) return this.readCalendar(calendarId,null);
        throw e;
      }
      if (!data || !Array.isArray(data.items || []) || (!data.nextPageToken && !data.nextSyncToken))
        throw new Error('구글 일정 목록을 모두 받지 못했습니다.');
      if (data.items?.some(e => !e.id || (e.status !== 'cancelled' && !e.etag))) throw new Error('구글 일정 정보를 다시 확인해야 합니다.');
      items.push(...(data.items || []));
      page = data.nextPageToken;
      if (!page) return { items, full:!token, token:data.nextSyncToken };
    } while (page);
  }

  async pull() {
    const state = this.state;
    const result = await this.readCalendar(state.calendars.work,state.cache && state.tokens?.work);
    const cache = result.full ? {} : { ...state.cache };
    if (result.full) {
      const seen = new Set(result.items.map(e => e.id));
      for (const rec of Object.values(state.events)) {
        if (rec.gone || rec.pending || seen.has(rec.id)) continue;
        try {
          const ev = await this.api('GET',eventPath(state) + '/' + encodeURIComponent(rec.id));
          if (!ev?.etag || ev.id !== rec.id) throw new Error('구글 일정을 다시 확인해야 합니다.');
          result.items.push(ev);
        } catch (e) {
          if (![404,410].includes(e.status)) throw e;
        }
      }
    }
    for (const event of result.items) {
      const k = remoteKey(event.id);
      if (event.status === 'cancelled') delete cache[k];
      else cache[k] = compact(event);
    }
    Object.assign(state,{ cache,tokens:{work:result.token} });
  }

  async insert(key, local) {
    const { events, cache } = this.state;
    // 응답이 유실되더라도 같은 ID로 재시도한다.
    if (!events[key]?.pending) {
      const id = copyId(this.state.calendars.work, 'event:' + key);
      events[key] = { pending:true, which:local.which, id, hash:local.hash };
      await this.save();
    }
    const rec = events[key];
    const k = remoteKey(rec.id);
    let remote = cache[k];
    if (!remote) {
      let made;
      try { made = await this.api('POST',eventPath(this.state),{ ...local.body,id:rec.id }); }
      catch (e) {
        if (e.status !== 409) throw e;
        made = await this.api('GET',eventPath(this.state) + '/' + encodeURIComponent(rec.id));
        if (made.status === 'cancelled' || made.extendedProperties?.private?.schoolCalendarKey !== key ||
            !same(signature(made),signature(local.body))) throw new Error('같은 업무가 다른 PC에서 변경되어 다음 동기화 때 다시 확인합니다.');
      }
      remote = compact(made);
      cache[remoteKey(remote.id)] = remote;
    }
    events[key] = snapshot(local,remote);
  }

  async changeLocal(before, next) {
    await this.store.serialize(async () => {
      if (this.store.tasks !== before) throw new Error('업무가 바뀌어 잠시 후 다시 맞춥니다.');
      await this.store.commit(next);
    });
  }

  // 앱에서 원문을 대조한 묶음만 처리한다. 일반 동기화에서는 제목만 보고 구글 일정을 지우지 않는다.
  async foldReviewed(key) {
    const {events,cache}=this.state;
    const all=localEvents(this.getTasks(),this.state);
    const item=all.get(key), leader=all.get(item?.representedBy);
    const rec=events[key], head=events[item?.representedBy];
    if (!leader || !item.entry.done || !head?.id || !rec?.id || head.id===rec.id ||
        head.gone || rec.gone || head.hash!==leader.hash || rec.hash!==item.hash)
      throw new Error('완료된 업무 묶음과 연결을 확인해 주세요.');
    const base=eventPath(this.state)+'/';
    const [a,b]=await Promise.all([head,rec].map(r=>this.api('GET',base+encodeURIComponent(r.id))));
    for(const [e,r] of [[a,head],[b,rec]]) {
      const saved=cache[remoteKey(r.id)];
      if (!saved || e.status!=='confirmed' || e.id!==r.id || !e.etag || e.etag!==r.etag ||
          e.etag!==saved.etag || compact(e).unsupported || !compact(e).done ||
          !same(signature(e),r.remote)) throw new Error('구글 일정이 바뀌었습니다.');
    }
    if(!same(timeFields(a),timeFields(b))) throw new Error('날짜가 다릅니다.');
    rec.foldedInto=head.id;
    await this.save();
    await this.api('DELETE',base+encodeURIComponent(rec.id),null,rec.etag);
    rec.gone=true;
    delete cache[remoteKey(rec.id)];
    await this.save();
  }

  async push() {
    const state = this.state;
    await this.ensureCalendars();
    await this.pull();
    const { events, cache } = state;
    if (this.store) {
      await this.store.serialize(async () => {
        const prev = this.getTasks();
        const tasks = identifyDates(prev,prev);
        if (tasks.some((t,i) => t !== prev[i])) await this.store.commit(tasks);
      });
    }
    let tasks = this.getTasks();
    let local = localEvents(tasks,state);
    // 이전 버전의 순번 키를 기존 구글 일정 ID에 연결한다.
    for (const [key,rec] of Object.entries(events)) {
      if (rec.local || rec.pending || !/:\d+$/.test(key)) continue;
      const [id,pos] = key.split(':');
      const task = tasks.find(t => t.id === id);
      const entry = task?.dates?.[Number(pos)];
      const stable = entry?.syncId ? id + ':' + entry.syncId : key;
      const item = local.get(stable);
      if (stable !== key) { delete events[key]; events[stable] = rec; }
      if (rec.gone) continue;
      const remote = cache[remoteKey(rec.id)];
      if (item && remote && !remote.unsupported) {
        const prior = eventBody(task,entry,true);
        const matched = rec.hash === digest({ ...prior,extendedProperties:{ private:{ schoolCalendarKey:key } } });
        if (matched || same(signature(item.body),signature(remote))) {
          Object.assign(rec,snapshot(item,remote),{ which:rec.which,
            ...(matched && remote.summary === prior.summary ? {local:signature(prior),color:prior.colorId || null} : {}),
            remote:signature(prior), descriptionHash:digest(prior.description) });
        }
      }
    }

    if (relinkEvents(tasks,state)) local = localEvents(tasks,state);
    const conflicts = [];
    const linked = new Set(Object.values(events).map(rec => remoteKey(rec.id)));
    let skipped = 0;
    for (const [key,rec] of Object.entries(events)) {
      if (tasks !== this.getTasks()) throw new Error('업무가 바뀌어 잠시 후 다시 맞춥니다.');
      let item = local.get(key);
      const k = remoteKey(rec.id);
      const remote = cache[k];
      if (remote?.unsupported) { skipped++; continue; }
      // 사용자가 구글 표시만 묶은 완료 일정은 원본 쪽지의 날짜를 지우지 않는다.
      if (rec.foldedInto) {
        if (!remote) {
          if (!item) { delete events[key]; continue; }
          if (rec.hash === item.hash && item.representedBy) { rec.gone=true; continue; }
          // 개별 업무를 다시 열거나 수정하면 별도 일정으로 되돌린다.
          events[key] = {pending:true,which:item.which,id:crypto.randomBytes(16).toString('hex'),hash:item.hash};
          await this.save();
          await this.insert(key,item);
          continue;
        }
        // Google 휴지통에서 직접 복원한 경우 버전 비교 후 일반 동기화로 복귀한다.
        if (!item) { skipped++; continue; }
        delete rec.foldedInto;
        delete rec.gone;
      }
      if (rec.gone) {
        // 휴지통에서 복원한 일정은 기존 업무에만 다시 붙인다.
        if (!remote || !rec.removed) continue;
        const task = tasks.find(t => t.id === key.split(':')[0]);
        if (!task || task.candidate || task.type !== rec.removed.type || task.repeat ||
            task.dates.length >= MAX_DATES || item) { skipped++; continue; }
        const restored = applyRemote(task,rec.removed.entry,remote,{
          summary:remote.summary !== rec.remote.summary, when:!same(timeFields(remote),rec.remote.when)
        });
        if (!restored) { skipped++; continue; }
        if (rec.removed.repeat && restored.dates.length === 1 && canRepeat(restored))
          restored.repeat = { ...rec.removed.repeat, edited:true };
        await this.changeLocal(tasks,tasks.map(t => t === task ? restored : t));
        tasks = this.getTasks();
        local = localEvents(tasks,state);
        events[key] = snapshot(local.get(key),remote);
        continue;
      }
      if (rec.pending && !remote) {
        if (item) { rec.which = item.which; await this.insert(key,item); }
        else delete events[key];
        continue;
      }
      if (!item && !remote) { delete events[key]; continue; }
      // 다른 PC에서 종류를 바꾼 단일 업무는 같은 일정 ID로 이어간다.
      if (remote && item && remote.which !== rec.which && item.which === rec.which && rec.local) {
        if (item.task.dates.length !== 1 || item.task.repeat || item.hash !== rec.hash) { skipped++; continue; }
        const next = { ...item.task,type:remote.which === 'info' ? '알아 둘 것' : '할 일',revision:item.task.revision+1 };
        await this.changeLocal(tasks,tasks.map(t => t === item.task ? next : t));
        tasks = this.getTasks();
        local = localEvents(tasks,state);
        item = local.get(key);
        rec.which = remote.which;
      }
      const path = eventPath(state) + '/' + encodeURIComponent(rec.id);
      const current = remote && signature(remote);
      const here = item && signature(item.body);
      const phone = {}, pc = {};
      for (const field of ['summary','when']) {
        phone[field] = !same(current?.[field],rec.remote?.[field]);
        pc[field] = !same(here?.[field],rec.local?.[field]);
      }
      const collision = !item ? remote.etag !== rec.etag || !tasks.length :
        !remote ? item.hash !== rec.hash :
        (!rec.local && (!same(here,current) || item.which !== remote.which)) || (item.which !== rec.which && remote.etag !== rec.etag) ||
        Object.keys(pc).some(f => phone[f] && pc[f] && !same(here[f],current[f]));
      const version = digest([key,item?.hash,remote?.etag]);
      const decision = collision && this.decision?.version === version ? this.decision.side : null;
      if (collision && !decision) {
        conflicts.push({ version, pc:caption(item?.body), google:caption(remote) });
        continue;
      }
      if (item && remote && item.which !== rec.which && decision === 'google') {
        if (item.task.dates.length !== 1 || item.task.repeat) { skipped++; continue; }
        const next = { ...item.task,type:rec.which === 'todo' ? '할 일' : '알아 둘 것', revision:item.task.revision + 1 };
        await this.changeLocal(tasks,tasks.map(t => t === item.task ? next : t));
        tasks = this.getTasks();
        local = localEvents(tasks,state);
        item = local.get(key);
      }
      if (!item) {
        if (decision === 'google' && remote && !item) {
          delete events[key];
          linked.delete(k);
          continue;
        }
        if (remote) {
          await this.api('DELETE',path,null,remote.etag);
          delete cache[k];
        }
        delete events[key];
        continue;
      }
      if (!remote && decision === 'pc') {
        // 삭제된 Google ID는 다시 쓸 수 없다. 명시적인 복원에만 새 ID를 발급한다.
        events[key] = {pending:true,which:item.which,id:crypto.randomBytes(16).toString('hex'),hash:item.hash};
        await this.save();
        await this.insert(key,item);
        continue;
      }
      if (decision === 'pc') {
        for (const f of Object.keys(pc)) if (pc[f]) phone[f] = false;
      }
      if (!remote || phone.summary || phone.when) {
        if (!this.store) { skipped++; continue; }
        const removed = !remote && { entry:item.entry,type:item.task.type,repeat:item.task.repeat };
        const updated = applyRemote(item.task,item.entry,remote,{...phone, abbreviated:!!state.displayTitles?.[key]});
        if (!updated) { skipped++; continue; }
        await this.changeLocal(tasks,tasks.map(t => t === item.task ? updated : t));
        tasks = this.getTasks();
        local = localEvents(tasks,state);
        item = local.get(key);
        if (!remote) { rec.gone = true; rec.removed = removed; continue; }
      }
      const body = item.body;
      const patch = {};
      if (item.which !== remote.which || item.entry.kind !== remote.kind || !!item.entry.done !== !!remote.done) {
        patch.extendedProperties = {private:{schoolKind:item.which,schoolDate:item.entry.kind,schoolDone:item.entry.done ? '1' : '0',
          ...(remote.sourceKey && {schoolCalendarKey:remote.sourceKey})}};
      }
      if (pc.summary && (!phone.summary || decision === 'pc') && here.summary !== current.summary) patch.summary = body.summary;
      if (pc.when && (!phone.when || decision === 'pc') && !same(here.when,current.when)) {
        const clear = body.start.date && remote.start.dateTime ? { dateTime:null, timeZone:null }
          : body.start.dateTime && remote.start.date ? { date:null } : {};
        patch.start = { ...clear,...body.start };
        patch.end = { ...clear,...body.end };
        if (body.start.dateTime && remote.start.dateTime) {
          const minutes = Math.round((Date.parse(remote.end.dateTime)-Date.parse(remote.start.dateTime))/60000);
          if (minutes > 0) patch.end = { ...body.end,dateTime:plusMinutes(item.entry.date,clock(item.entry.time),minutes) };
        }
      }
      if (remote.descriptionHash === rec.descriptionHash && remote.descriptionHash !== digest(body.description)) patch.description = body.description;
      if (rec.color !== (body.colorId || null)) patch.colorId = body.colorId || null;
      if (rec.reminders !== digest(body.reminders)) patch.reminders = body.reminders;
      if (Object.keys(patch).length) cache[k] = compact(await this.api('PATCH',path,patch,remote.etag));
      events[key] = snapshot(item,cache[k]);
    }
    const additions = [], inbound = new Map();
    const byId = new Map(tasks.map(task => [task.id,task]));
    if (this.store) for (const [k,remote] of Object.entries(cache)) {
      if (linked.has(k)) continue;
      if (remote.unsupported) { skipped++; continue; }
      const which = remote.which;
      const entry = readDate(remote);
      // 이전 앱 달력에서 가져온 날짜는 이 PC의 첫 연결일보다 앞서도 연결한다.
      if (lastDay(entry) < state.since && !remote.sourceKey) continue;
      const title = (remote.sourceKey || remote.done ? remote.summary?.replace(/^[✓□◇●]\s+/,'') : remote.summary)?.trim();
      if (!title || title.length > 180 || /[\x00-\x1f]/.test(title)) { skipped++; continue; }
      const id = importedTaskId(state.calendars.work,remote.id);
      if (!byId.has(id)) {
        const task = this.store.googleTask(id,title,which,{ ...entry,...(remote.done && {done:true}),label:title.slice(0,LABEL_MAX),syncId:crypto.randomUUID() });
        additions.push(task);
        byId.set(id,task);
      }
      inbound.set(id + ':' + byId.get(id).dates[0]?.syncId,remote);
    }
    if (additions.length) {
      await this.changeLocal(tasks,[...tasks,...additions]);
      tasks = this.getTasks();
    }
    if (inbound.size) local = localEvents(tasks,state,inbound);
    for (const [key,remote] of inbound) {
      if (local.has(key)) events[key] = snapshot(local.get(key),remote);
    }
    for (const [key,item] of pendingNotices(local, events, this.store)) {
      if (tasks !== this.getTasks()) throw new Error('업무가 바뀌어 잠시 후 다시 맞춥니다.');
      if (!events[key] && !item.representedBy) await this.insert(key,item);
    }
    state.conflicts = conflicts;
    state.skipped = skipped;
    await this.save();
  }

}

module.exports = { GoogleCalendarSync, identifyDates, desiredEvents, eventBody, RULES, SCOPES };
