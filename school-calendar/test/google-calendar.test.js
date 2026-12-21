'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CalendarStore } = require('../store');
const { GoogleCalendarSync, desiredEvents, eventBody, identifyDates } = require('../google-calendar');

// 가짜 구글 캘린더(이벤트·캘린더를 메모리에 둔다).
function fakeGoogle() {
  const db = { calendars: {}, seq: 0, calls: [] };
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    db.calls.push(method);
    if (url.includes('/calendar/v3/') && method !== 'GET') (db.writes ??= []).push([method,url]);
    if (url.includes('oauth2.googleapis.com/token')) return reply(200, { access_token: 'a', expires_in: 3600 });
    const parts = new URL(url).pathname.replace('/calendar/v3/', '').split('/').map(decodeURIComponent);
    const body = init.body && JSON.parse(init.body);
    if (parts[0] === 'users') {
      if (db.denied) return reply(403,{});
      if (method === 'GET') {
        const items = Object.values(db.calendars).map(({events,...c}) => ({accessRole:'owner',...c}));
        return reply(200,{items});
      }
      const c = db.calendars[parts[3]];
      if (!c) return reply(404,{});
      Object.assign(c,body);
      return reply(200,c);
    }
    if (parts.length === 1 && method === 'POST') {
      const id = `cal${++db.seq}`;
      db.calendars[id] = { ...body, id, etag:'v1', events: {} };
      return reply(200, db.calendars[id]);
    }
    const cal = db.calendars[parts[1]];
    if (!cal) return reply(404, {});
    if (parts.length === 2) {
      if (method === 'DELETE') { delete db.calendars[parts[1]]; return reply(204); }
      if (method === 'PATCH') {
        if (init.headers['If-Match'] !== cal.etag) return reply(412,{});
        Object.assign(cal,body,{etag:String(++db.seq)});
      }
      return reply(200, cal);
    }
    if (parts.length === 3 && method === 'GET') {
      const params = new URL(url).searchParams;
      if (db.expire && params.has('syncToken')) { db.expire = false; return reply(410,{}); }
      if (db.failPage && params.has('pageToken')) return reply(403,{});
      const items = params.has('syncToken') && db.noChanges ? [] : JSON.parse(JSON.stringify(Object.values(cal.events)));
      if (db.page && !params.has('pageToken')) return reply(200,{items:[],nextPageToken:'two'});
      return reply(200,{ items, nextSyncToken:'s' });
    }
    if (parts.length === 3 && method === 'POST') {
      const id = body.id || 'ev' + (++db.seq);
      if (cal.events[id]) return reply(409,{});
      cal.events[id] = { ...body, id, status: 'confirmed',etag:String(++db.seq) };
      return reply(200, cal.events[id]);
    }
    const ev = cal.events[parts[3]];
    if (!ev) return reply(404, {});
    if (method === 'GET') return reply(200, ev);
    if (db.race) { db.race = false; ev.etag = String(++db.seq); ev.summary = '방금 수정'; }
    if (init.headers['If-Match'] !== ev.etag) return reply(412,{});
    if (method === 'PATCH') {
      Object.assign(ev,body,{etag:String(++db.seq)});
      return reply(200,ev);
    }
    if (method === 'DELETE') { ev.status = 'cancelled'; return reply(204); }
    return reply(400, {});
  };
  const live = () => Object.values(db.calendars).filter(c => !c.hidden).flatMap(cal => Object.values(cal.events).filter(ev => ev.status !== 'cancelled').map(ev => ({ cal: cal.summary, summary: ev.summary })));
  return { db, fetchImpl, live };
}

function setup(tasks, real = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-'));
  const clientFile = path.join(dir, 'google-client.json');
  fs.writeFileSync(clientFile, JSON.stringify({ installed: { client_id: 'x.apps.googleusercontent.com', client_secret: 's' } }));
  const google = fakeGoogle();
  const box = real ? new CalendarStore({ dataDir:dir, inboxDir:dir }) : { tasks };
  if (real) {
    box.tasks = tasks.map(t => ({revision:0, ...t}));
    box.identifyDates = identifyDates;
  }
  const sync = new GoogleCalendarSync({
    dataDir: dir, clientFile, fetchImpl: google.fetchImpl, store:real ? box : null,
    protect: text => Buffer.from(text).toString('base64'), unprotect: value => Buffer.from(value, 'base64').toString(),
    openExternal: async () => {}, getTasks: () => box.tasks
  });
  sync.state = { ...sync.state, connected: true, email: 't@example.com', token: sync.protect(JSON.stringify({ refresh_token: 'r' })), since: '2026-11-01' };
  return { sync, google, box, dir };
}

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
test('끝낸 일정은 구글에서도 완료로 표시하고 알림을 뺀다', () => {
  const task = { type: '할 일', title: '협의', done: false };
  const entry = { date: '2026-12-27', label: '협의', kind: '그날', time: '15:00' };
  const event = eventBody(task, { ...entry, done: true });
  assert.equal(event.summary, '✓ 협의');
  assert.deepEqual(event.reminders.overrides, []);
  assert.equal(eventBody({ ...task, done: true }, entry).summary, '● 협의');
});

const tasks = () => [
  { id: uuid(1), type: '할 일', title: '참여율 제출', done: false, dates: [{ date: '2026-12-27', label: '참여율 제출', kind: '까지', done: false }] },
  { id: uuid(2), type: '알아 둘 것', title: '보안 점검', done: false, dates: [{ date: '2026-12-30', label: '보안 점검', kind: '그날' }] },
  { id: uuid(3), type: '없음', title: '인사', done: false, dates: [] },
  { id: uuid(4), type: '할 일', title: '후보', candidate: { roomKey: 'r' }, done: false, dates: [{ date: '2026-12-28', label: '후보', kind: '그날' }] }
];

test('보낼 일정: 숨김·후보는 빼고, 연결 전에 끝난 일정도 뺀다', () => {
  const list = desiredEvents([...tasks(), { id: uuid(5), type: '할 일', title: '옛 일', done: false, dates: [{ date: '2026-10-01', label: '옛 일', kind: '그날' }] }], '2026-11-01');
  assert.deepEqual(list.map(e => [e.which, e.body.summary]), [['todo', '□ 참여율 제출'], ['info', '◇ 보안 점검']]);
});

test('모양: 교시는 제목 앞, 시간은 시간 일정, 끝냄은 회색 ✓, 메모는 보내지 않는다', () => {
  const task = { id: uuid(9), type: '할 일', title: '협의', memo: '학생 이름', important: true, done: false, dates: [] };
  assert.equal(eventBody(task, { date: '2026-12-01', label: '협의', kind: '그날', time: '6교시' }).summary, '● 6교시 협의');
  const timed = eventBody(task, { date: '2026-12-01', label: '협의', kind: '그날', time: '15:30' });
  assert.equal(timed.start.dateTime, '2026-12-01T15:30:00');
  assert.equal(timed.colorId, '9');
  assert.doesNotMatch(timed.description, /학생 이름/);
  const done = eventBody(task, { date: '2026-12-01', label: '협의', kind: '까지', done: true });
  assert.equal(done.summary, '✓ 협의');
  assert.equal(done.colorId, '8');
  assert.deepEqual(eventBody(task, { date: '2026-12-01', end: '2026-12-03', label: '주간', kind: '기간' }).end, { date: '2026-12-04' });
});

test('맞춰 놓기: 넣고, 다시 해도 그대로, 고치면 고치고, 숨기면 지운다', async () => {
  const { sync, google, box } = setup(tasks());
  await sync.push();
  assert.deepEqual(google.live().map(e => e.summary).sort(), ['□ 참여율 제출', '◇ 보안 점검']);
  const calls = google.db.calls.length;
  await sync.push();
  assert.equal(google.db.calls.filter((_, i) => i >= calls).filter(m => m !== 'GET').length, 0, '바뀐 게 없으면 쓰지 않는다');
  box.tasks = box.tasks.map(t => t.id === uuid(1) ? { ...t, dates: [{ ...t.dates[0], done: true }] } : t);
  await sync.push();
  assert.ok(google.live().some(e => e.summary === '✓ 참여율 제출'));
  box.tasks = box.tasks.map(t => t.id === uuid(2) ? { ...t, type: '없음' } : t);
  await sync.push();
  assert.deepEqual(google.live().map(e => e.summary), ['✓ 참여율 제출']);
});

test('구글에서 지운 일정은 되살리지 않고, 종류만 바꾸면 업무 안에서 유지한다', async () => {
  const { sync, google, box } = setup(tasks());
  await sync.push();
  for (const cal of Object.values(google.db.calendars)) for (const ev of Object.values(cal.events)) if (ev.summary === '◇ 보안 점검') ev.status = 'cancelled';
  box.tasks = box.tasks.map(t => t.id === uuid(2) ? { ...t, dates: [{ ...t.dates[0], label: '보안 점검(변경)' }] } : t);
  await sync.push();
  assert.ok(!google.live().some(e => e.summary.startsWith('◇ 보안 점검')));
  box.tasks = box.tasks.map(t => t.id === uuid(1) ? { ...t, type: '알아 둘 것' } : t);
  await sync.push();
  assert.deepEqual(google.live(), [{ cal: '업무', summary: '◇ 참여율 제출' }]);
});

test('연결이 끝나면(invalid_grant) 연결 끊김으로 표시하고 다시 연결을 안내한다', async () => {
  const { sync } = setup(tasks());
  sync.fetch = async url => (url.includes('token')
    ? { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }
    : { ok: true, status: 200, json: async () => ({}) });
  sync.access = null;
  await sync.sync();
  assert.equal(sync.view().connected, false);
  assert.match(sync.view().error, /다시 연결/);
});

test('앱 번호 파일이 없으면 기능을 숨긴다', () => {
  const { sync, dir } = setup([]);
  fs.rmSync(path.join(dir, 'google-client.json'));
  assert.equal(sync.view().available, false);
});

test('캘린더 삭제에 실패하면 연결을 유지하고 오류를 알린다', async () => {
  const { sync } = setup(tasks());
  await sync.push();
  let fail;
  sync.api = () => new Promise((_, reject) => { fail = reject; });
  const disconnect = sync.disconnect({ removeCalendars: true });
  await new Promise(resolve => setImmediate(resolve));
  let pushed = false;
  sync.push = async () => { pushed = true; };
  sync.schedule(0);
  await sync.sync();
  assert.equal(pushed, false);
  fail(Object.assign(new Error('request failed'), { status: 503 }));
  await assert.rejects(disconnect, /모두 지우지 못했습니다/);
  assert.equal(sync.view().connected, true);
});

test('짧은 일정명과 원래 업무명, 마감일을 보존한다', () => {
  const body = eventBody({ type: '할 일', title: '2학기 교과 세부능력 및 특기사항 입력' },
    { date: '2026-12-11', kind: '까지', label: '6교시 교과 세특 입력', time: '6교시' });
  assert.equal(body.summary, '□ 6교시 교과 세특 입력');
  assert.match(body.description, /2학기 교과 세부능력 및 특기사항 입력/);
  assert.match(body.description, /마감일/);
});
function fixture() {
  const ctx = setup(tasks(),true);
  const {sync,google,box} = ctx;
  const cal = () => google.db.calendars[sync.state.calendars.work];
  const first = () => Object.values(cal().events).find(e => e.status !== 'cancelled' && e.extendedProperties?.private?.schoolKind !== 'info');
  const edit = patch => { Object.assign(first(),patch,{etag:String(++google.db.seq)}); };
  const change = patch => { box.tasks = box.tasks.map((t,i) => i ? t : {...t,dates:[{...t.dates[0],...patch}]}); };
  return {...ctx,cal,first,edit,change};
}

test('구글 날짜와 앱 제목은 함께 반영하고 원문 자료와 마감을 지킨다', async () => {
  const {sync,box,edit,change,first} = fixture();
  box.tasks[0].memo = '개인 메모';
  await sync.push();
  change({label:'최종 제출'});
  edit({start:{date:'2027-01-03'},end:{date:'2027-01-04'},location:'회의실'});
  await sync.push();
  assert.equal(box.tasks[0].dates[0].date,'2027-01-03');
  assert.equal(box.tasks[0].dates[0].kind,'까지');
  assert.equal(box.tasks[0].memo,'개인 메모');
  assert.equal(first().summary,'□ 최종 제출');
  assert.equal(first().location,'회의실');
  assert.doesNotMatch(JSON.stringify(first()),/개인 메모/);
});

test('같은 필드 충돌은 보류하고 선택한 최신 값만 적용한다', async () => {
  const {sync,box,edit,change,first} = fixture();
  await sync.push();
  change({label:'PC 제목'});
  edit({summary:'휴대폰 제목'});
  await sync.push();
  assert.equal(first().summary,'휴대폰 제목');
  assert.equal(box.tasks[0].dates[0].label,'PC 제목');
  const [choice] = sync.view().conflicts;
  edit({summary:'또 수정'});
  await sync.sync({version:choice.version,side:'pc'});
  assert.equal(first().summary,'또 수정');
  await sync.sync({version:sync.view().conflicts[0].version,side:'google'});
  assert.equal(box.tasks[0].dates[0].label,'또 수정');
  assert.deepEqual(sync.view().conflicts,[]);
});

test('날짜 순서를 바꾸고 한 날짜를 지워도 다른 날짜와 연결은 그대로다', async () => {
  const {sync,box,edit,cal} = fixture();
  box.tasks[0].dates.push({date:'2027-01-05',label:'후속',kind:'그날'});
  await sync.push();
  const other = Object.values(cal().events).find(e => e.summary === '● 후속');
  box.tasks[0].dates.reverse();
  edit({status:'cancelled'});
  await sync.push();
  assert.deepEqual(box.tasks[0].dates.map(d => d.label),['후속']);
  assert.equal(cal().events[other.id].status,'confirmed');
  await sync.push();
  assert.equal(Object.values(cal().events).length,3);
});

test('구글에서 추가한 기간과 시간 일정을 중복 없이 읽고 삭제해도 메모는 보존한다', async () => {
  const {sync,box,cal,google} = fixture();
  await sync.push();
  cal().events.extra = {id:'extra',etag:'new',summary:'겨울학교',start:{date:'2027-01-02'},end:{date:'2027-01-05'}};
  cal().events.timed = {extendedProperties:{private:{schoolKind:'info'}},id:'timed',etag:'timed',summary:'회의',start:{dateTime:'2027-01-02T02:30:00Z'},end:{dateTime:'2027-01-02T04:30:00Z'}};
  google.db.page = true;
  await sync.push();
  google.db.expire = true;
  await sync.push();
  const added = box.tasks.find(t => t.title === '겨울학교');
  assert.equal(added.dates[0].end,'2027-01-04');
  const meeting = box.tasks.find(t => t.title === '회의');
  assert.equal(meeting.type,'알아 둘 것');
  assert.equal(meeting.dates[0].time,'11:30');
  assert.equal(box.tasks.length,6);
  added.memo = '남겨 둠';
  cal().events.extra.status = 'cancelled';
  await sync.push();
  assert.deepEqual(box.tasks.find(t=>t.id===added.id).dates,[]);
  assert.equal(box.tasks.find(t=>t.id===added.id).memo,'남겨 둠');
});

test('수정과 삭제가 엇갈리면 자동으로 삭제하거나 되살리지 않는다', async () => {
  const {sync,box,edit,change,first} = fixture();
  await sync.push();
  change({date:'2027-01-10'});
  edit({status:'cancelled'});
  await sync.push();
  assert.equal(sync.view().conflicts.length,1);
  assert.equal(first(),undefined);
  assert.equal(box.tasks[0].dates[0].date,'2027-01-10');
  await sync.sync({version:sync.view().conflicts[0].version,side:'pc'});
  assert.equal(first().start.date,'2027-01-10');
  edit({summary:'구글에서 수정'});
  box.tasks = box.tasks.slice(1);
  await sync.push();
  assert.equal(sync.view().conflicts.length,1);
  assert.equal(first().summary,'구글에서 수정');
});

test('목록 일부 실패와 저장 직전 수정은 덮어쓰지 않는다', async () => {
  const {sync,google,change,first} = fixture();
  await sync.push();
  google.db.page = google.db.failPage = true;
  change({label:'학교 수정'});
  await assert.rejects(sync.push(),{status:403});
  assert.equal(first().summary,'□ 참여율 제출');
  google.db.failPage = false;
  google.db.race = true;
  await assert.rejects(sync.push(),{status:412});
  assert.equal(first().summary,'방금 수정');
  await sync.push();
  assert.equal(sync.view().conflicts.length,1);
});

test('구글 휴지통 복원은 기존 쪽지 업무의 날짜를 되살린다', async () => {
  const {sync,box,edit,first} = fixture();
  box.tasks[0].noteId = 'original';
  await sync.push();
  const event = first();
  edit({status:'cancelled'});
  await sync.push();
  assert.equal(box.tasks[0].dates.length,0);
  event.status = 'confirmed';
  await sync.push();
  await sync.push();
  assert.equal(box.tasks.length,4);
  assert.equal(box.tasks[0].noteId,'original');
  assert.equal(box.tasks[0].dates[0].kind,'까지');
});

test('기존 순번 연결에서 구글에 수정한 제목을 새 일정 생성 없이 가져온다',async () => {
  const {sync,box,cal,google} = fixture();
  await sync.ensureCalendars();
  const t = box.tasks[0], key = t.id + ':0';
  const body = {...eventBody(t,t.dates[0],true),extendedProperties:{private:{schoolCalendarKey:key}}};
  const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0,16);
  sync.state.events[key] = {id:'old',which:'todo',hash};
  cal().events.old = {...body,id:'old',etag:'e',summary:'전화에서 변경'};
  await sync.push();
  await sync.push();
  assert.equal(box.tasks[0].title,'전화에서 변경');
  assert.equal(google.live().length,2);
  assert.equal(Object.keys(cal().events).length,2);
  assert.match(cal().events.old.description,/마감일/);
});

test('구글에서 만든 반복·초대는 건드리지 않고 학교 외 캘린더도 제외한다', async () => {
  const {sync,box,cal,google} = fixture();
  await sync.push();
  const e = {etag:'a',summary:'외부 일정',start:{date:'2027-01-04'},end:{date:'2027-01-05'}};
  cal().events.series = {...e,id:'series',recurrence:['RRULE:FREQ=DAILY']};
  cal().events.invite = {...e,id:'invite',attendees:[{}]};
  google.db.calendars.other = {events:{private:{...e,id:'private'}}};
  await sync.push();
  assert.equal(sync.view().skipped,2);
  assert.equal(box.tasks.length,4);
});

test('다른 PC에서 확인할 것으로 바꿔도 같은 일정과 연결한다',async () => {
  const {sync,box,google,first} = fixture();
  await sync.push();
  const e = first();
  e.extendedProperties.private.schoolKind = 'info';
  e.etag = 'moved';
  await sync.push();
  await sync.push();
  assert.equal(box.tasks.length,4);
  assert.equal(box.tasks[0].type,'알아 둘 것');
  assert.equal(google.live().length,2);
});

test('기존 앱 편집에서 정렬이 바뀌어도 구글의 일정 ID가 유지된다',async () => {
  const {sync,box,first} = fixture();
  box.tasks[0].dates.push({date:'2027-01-05',label:'후속',kind:'그날'});
  await sync.push();
  const task = box.tasks[0], e = first();
  await box.update(task.id,{ revision:task.revision, dates:[{...task.dates[0],date:'2027-01-10',label:'다음 제출'},task.dates[1]] });
  await sync.push();
  assert.equal(e.start.date,'2027-01-10');
  assert.equal(e.summary,'□ 다음 제출');
  assert.equal(box.tasks[0].dates[1].syncId,task.dates[0].syncId);
});

test('증분 목록이 비어도 연결을 유지하고 다시 실행해도 복제하지 않는다',async () => {
  const {sync,google,box,first} = fixture();
  await sync.push();
  google.db.noChanges = true;
  sync.state = JSON.parse(fs.readFileSync(sync.file,'utf8'));
  const n = google.db.calls.length;
  await sync.push();
  assert.equal(google.db.calls.slice(n).filter(m=>m!=='GET').length,0);
  assert.equal(box.tasks[0].dates.length,1);
  assert.equal(first().summary,'□ 참여율 제출');
});

test('일정 생성 응답 유실 뒤 다시 맞춰도 한 건만 남는다',async () => {
  const {sync,google,box} = fixture();
  const api = sync.api.bind(sync);
  let lost = false;
  sync.api = async (...args) => {
    const reply = await api(...args);
    if (!lost && args[0] === 'POST' && args[1].endsWith('/events')) {
      lost = true;
      throw new Error('응답 유실');
    }
    return reply;
  };
  await assert.rejects(sync.push(),/응답 유실/);
  sync.state = JSON.parse(fs.readFileSync(sync.file,'utf8'));
  await sync.push();
  await sync.push();
  assert.equal(box.tasks.length,4);
  assert.equal(google.live().length,2);
});

test('종일 일정을 시각 일정으로 옮겨도 날짜와 시각을 섞어 보내지 않는다',async () => {
  const {sync,change,first} = fixture();
  await sync.push();
  change({time:'14:00'});
  await sync.push();
  assert.equal(first().start.date,null);
  assert.equal(first().start.dateTime,'2026-12-27T14:00:00');
  change({time:''});
  await sync.push();
  assert.equal(first().start.dateTime,null);
  assert.equal(first().start.date,'2026-12-27');
});

function oldSchool(ctx) {
  const {sync, google, box} = ctx;
  const old = (id,kind,task) => {
    const which = kind === 'todo';
    const key = task.id + ':0';
    const body = {...eventBody(task,task.dates[0],true), extendedProperties:{private:{schoolCalendarKey:key}}};
    const hash = require('node:crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0,16);
    const event = {id:id+'1',...body,etag:'e1',status:'confirmed'};
    google.db.calendars[id] = {id,etag:'c1',summary:which?'학교 할 일':'학교 알림',description:'학교 업무 캘린더 앱이 넣는 '+
      (which?'할 일':'확인할 것')+'입니다. 고칠 때는 앱에서 고쳐 주세요.', events:{[event.id]:event}};
    return {id:event.id,which:kind,hash};
  };
  const a = old('a','todo',box.tasks[0]), b = old('b','info',box.tasks[1]);
  sync.state.calendars = {todo:'a',info:'b'};
  sync.state.events = {[box.tasks[0].id+':0']:a,[box.tasks[1].id+':0']:b};
  return old;
}
function another(ctx, tasks) {
  const pc = setup(tasks,true);
  pc.sync.fetch = ctx.google.fetchImpl;
  return pc;
}

test('기존 네 달력의 일정과 연결을 보존하고 재설치·다른 PC에서 같은 업무 달력을 찾는다',async () => {
  const ctx = fixture(), {sync,box,google} = ctx;
  const old = oldSchool(ctx);
  for (const [n,kind] of [[5,'todo'],[6,'info']]) {
    const label = '이전 업무 '+ n;
    old('old'+n,kind,{id:uuid(n),type:kind==='todo'?'할 일':'알아 둘 것',title:label,dates:[{kind:'그날',date:'2027-01-07',label}]});
  }
  await sync.push();
  assert.deepEqual(sync.state.calendars,{work:'a'});
  assert.equal(google.live().length,4);
  assert.equal(Object.values(google.db.calendars).filter(c=>c.hidden).length,3);
  assert.equal(google.db.calendars.b.events.b1.summary,'보안 점검');
  assert.equal(google.db.calendars.a.events.a1.summary,'□ 참여율 제출');
  assert.equal(box.tasks.length,6);
  assert.deepEqual(sync.view().conflicts,[]);
  for (const original of [tasks(),[],JSON.parse(JSON.stringify(box.tasks))]) {
    const pc = another(ctx,original);
    await pc.sync.push();
    await pc.sync.push();
    assert.equal(pc.sync.state.calendars.work,'a');
    assert.equal(google.live().length,4);
    assert.equal(Object.keys(google.db.calendars).length,4);
  }
});

test('원본을 옮기는 중 응답이 유실돼도 원본은 보이고 다시 실행하면 한 건만 남는다', async()=>{
  const ctx = fixture(), {sync,google} = ctx;
  oldSchool(ctx);
  const api = sync.api.bind(sync);
  let lost = false;
  sync.api = async (...args) => {
    const result = await api(...args);
    if (!lost && args[0]==='POST' && args[1].endsWith('/events')) { lost=true; throw new Error('이전 중단'); }
    return result;
  };
  await assert.rejects(sync.push(),/이전 중단/);
  assert.ok(!google.db.calendars.b.hidden);
  await sync.push();
  assert.equal(google.live().length,2);
  assert.equal(google.db.calendars.b.hidden,true);
  assert.deepEqual(sync.view().conflicts,[]);
});

test('목록 권한을 거부하거나 같은 이름의 개인 달력이 있으면 추측해서 쓰지 않는다',async()=>{
  const {sync,google} = fixture();
  google.db.denied = true;
  await assert.rejects(sync.push(),/목록 읽기/);
  assert.equal(sync.view().needConsent,true);
  google.db.denied = false;
  google.db.calendars.mine={id:'mine',summary:'업무',events:{}};
  await assert.rejects(sync.push(),/구분/);
  assert.ok(google.db.calls.every(m=>m==='GET'||m==='POST' && google.db.calls.indexOf(m)===0));
  assert.deepEqual(Object.keys(google.db.calendars),['mine']);
  assert.deepEqual(google.db.calendars.mine.events,{});
});

test('첫 달력 생성 응답이 유실되어도 재시도에서 기존 ID를 찾아 재사용한다',async()=>{
  const {sync,google} = fixture();
  const api = sync.api.bind(sync);
  sync.api = async (...args) => {
    const value = await api(...args);
    if (args[0]==='POST' && args[1]==='/calendars') throw new Error('유실');
    return value;
  };
  await assert.rejects(sync.push(),/유실/);
  await sync.push();
  assert.equal(Object.values(google.db.calendars).length,1);
  assert.equal(google.live().length,2);
});

test('이전 중 수정된 원본은 숨기거나 덮어쓰지 않는다',async()=>{
  const ctx=fixture(), {sync,google}=ctx;
  oldSchool(ctx);
  const api=sync.api.bind(sync);
  sync.api=async (...args)=>{
    const value=await api(...args);
    if(args[0]==='POST' && args[1].endsWith('/events')) Object.assign(google.db.calendars.b.events.b1,{etag:'changed',summary:'다시 고침'});
    return value;
  };
  await assert.rejects(sync.push(),/달라져/);
  assert.ok(!google.db.calendars.b.hidden);
  assert.equal(google.db.calendars.b.events.b1.summary,'다시 고침');
});

test('설치 정보가 없어도 처음 연결하는 두 PC 사이에 달력과 일정을 중복 생성하지 않는다',async()=>{
  const ctx = fixture();
  await ctx.sync.push();
  const pc = another(ctx,tasks());
  await pc.sync.push();
  assert.equal(ctx.google.live().length,2);
  assert.deepEqual(pc.sync.state.calendars,ctx.sync.state.calendars);
  pc.box.tasks[0].dates[0].label = '새 PC에서 수정';
  await pc.sync.push();
  await ctx.sync.push();
  assert.equal(ctx.box.tasks[0].dates[0].label,'새 PC에서 수정');
});

test('동시에 최초 연결한 두 PC는 업무 달력 하나만 표시하고 같은 날짜를 한 번만 쓴다',async()=>{
  const ctx=fixture();
  const peer=another(ctx,structuredClone(ctx.box.tasks));
  await Promise.all([ctx.sync.push(),peer.sync.push()]);
  assert.deepEqual(ctx.sync.state.calendars,peer.sync.state.calendars);
  assert.equal(ctx.google.live().length,2);
  assert.equal(Object.values(ctx.google.db.calendars).filter(c=>!c.hidden).length,1);
});

test('구글에서 기존 업무 제목이 바뀐 뒤 재설치하면 원래 자료에 연결하고 덮어쓰지 않는다', async()=>{
  const ctx=fixture();
  await ctx.sync.push();
  ctx.edit({summary:'다른 제목'});
  const pc=another(ctx,tasks());
  await pc.sync.push();
  assert.equal(ctx.google.live().length,2);
  assert.equal(pc.sync.view().conflicts.length,1);
  assert.equal(ctx.first().summary,'다른 제목');
  await pc.sync.sync({version:pc.sync.view().conflicts[0].version,side:'google'});
  assert.equal(pc.box.tasks[0].title,'다른 제목');
  assert.equal(pc.box.tasks[0].dates[0].kind,'까지');
});

test('다른 PC에서 완료와 마감, 확인할 것을 복원하고 연결 해제는 이 PC에만 적용한다',async()=>{
  const ctx=fixture();
  ctx.change({done:true});
  await ctx.sync.push();
  const peer=another(ctx,[]);
  await peer.sync.push();
  const todo=peer.box.tasks.find(t=>t.type==='할 일');
  assert.equal(todo.dates[0].kind,'까지');
  assert.equal(todo.dates[0].done,true);
  assert.equal(todo.title,'참여율 제출');
  assert.equal(peer.box.tasks.find(t=>t.type==='알아 둘 것').title,'보안 점검');
  const calls=ctx.google.db.calls.length;
  await peer.sync.disconnect();
  assert.equal(ctx.google.db.calls.length,calls);
  assert.equal(ctx.sync.view().connected,true);
  assert.equal(ctx.google.live().length,2);
});

test('이전할 수 없는 일정이 있으면 달력 이름과 원본을 변경하기 전에 멈춘다',async()=>{
  const ctx=fixture();
  oldSchool(ctx);
  const calendars=ctx.google.db.calendars;
  calendars.b.events.b1.recurrence=['RRULE:FREQ=DAILY'];
  const before=structuredClone(calendars);
  await assert.rejects(ctx.sync.push(),/반복/);
  assert.deepEqual(calendars,before);
});

test('연결된 달력이 사라진 경우 새 달력을 만들거나 앱 일정을 지우지 않는다',async()=>{
  const ctx=fixture();
  await ctx.sync.push();
  delete ctx.google.db.calendars[ctx.sync.state.calendars.work];
  ctx.sync.checkedWork=null;
  await assert.rejects(ctx.sync.push(),/기존 달력/);
  assert.equal(ctx.box.tasks.length,4);
  assert.deepEqual(ctx.google.db.calendars,{});
});

test('목록 표시 변경만 거부해도 복사본을 확인하고 원본을 보존한다',async()=>{
  const ctx=fixture();
  oldSchool(ctx);
  const {sync,google}=ctx;
  const api=sync.api.bind(sync);
  sync.api=async (m,url,...args)=>{
    if(m==='PATCH' && url.startsWith('/users/me/calendarList/')) throw Object.assign(new Error('권한'),{status:401});
    return api(m,url,...args);
  };
  await sync.push();
  const before=Object.keys(google.db.calendars.a.events);
  sync.checkedWork=null;
  await sync.push();
  assert.equal(sync.view().hidePending,1);
  assert.equal(google.db.calendars.b.events.b1.summary,'보안 점검');
  assert.deepEqual(Object.keys(google.db.calendars.a.events),before);
  assert.equal(before.length,2);
});

test('첫 연결 전 앱이 등록한 일정도 가져오되 무관한 과거 업무를 다시 내보내지 않는다',async()=>{
 const ctx=fixture();
 await ctx.sync.push();
 const pc=another(ctx,[]);
 pc.sync.state.since='2027-02-01';
 await pc.sync.push();
 await pc.sync.push();
 assert.equal(pc.box.tasks.length,2);
 assert.equal(pc.sync.view().counts.events,2);
 assert.equal(ctx.google.live().length,2);
});

test('짧은 표시는 업무 원제목과 날짜를 보존하고 구글에서 고친 표시명은 기호 없이 읽는다',async()=>{
  const {sync,box,edit,first}=fixture();
  const title='이번 학기 전체 신청 현황을 정리해서 제출';
  box.tasks[0].title=title;
  Object.assign(box.tasks[0].dates[0],{label:title,shortLabel:'신청 현황 제출'});
  await sync.push();
  assert.equal(first().summary,'□ 신청 현황 제출');
  assert.equal(first().colorId,'11');
  assert.ok(first().description.includes(title));
  edit({summary:'□ 신청 현황 보고'});
  await sync.push();
  await sync.push();
  assert.equal(box.tasks[0].title,title);
  assert.equal(box.tasks[0].dates[0].label,'신청 현황 보고');
  assert.equal(first().summary,'□ 신청 현황 보고');
});

async function reviewedPair() {
  const ctx=fixture(),{sync,box}=ctx;
  const a=box.tasks[0];
  a.noteId='primary';
  a.dates[0].done=true;
  const b=structuredClone(a);
  b.id=uuid(7);b.noteId='followup';b.title='재안내';
  box.tasks.push(b);
  await sync.push();
  const {linkReviewedNotices}=require('../renderer/task-model');
  [box.tasks[0],box.tasks[box.tasks.length-1]]=linkReviewedNotices([box.tasks[0],box.tasks.at(-1)],a.id);
  const key=Object.keys(sync.state.events).find(k=>k.startsWith(b.id+':'));
  return {...ctx,key};
}

test('구글에는 검토한 대표 한 건만 남기고 원본 날짜는 보존하며 개별 변경 시 분리한다',async()=>{
  const {sync,box,google,key,cal}=await reviewedPair();
  const before=structuredClone(box.tasks);
  const id=sync.state.events[key].id;
  await sync.foldReviewed(key);
  await sync.push(); await sync.push();
  assert.deepEqual(box.tasks,before);
  assert.equal(google.live().length,2);
  assert.equal(cal().events[id].status,'cancelled');
  assert.equal(sync.view().counts.events,2);
  box.tasks.at(-1).dates[0].done=false;
  await sync.push(); await sync.push();
  assert.equal(google.live().length,3);
  assert.notEqual(sync.state.events[key].id,id);
  assert.equal(sync.view().conflicts.length,0);
});

test('원격 변경이나 원본 복원은 해당 일정을 다시 지우지 않는다',async()=>{
  const {sync,google,cal,key}=await reviewedPair();
  const rec=sync.state.events[key], event=cal().events[rec.id];
  const old=event.etag;
  event.etag='different';
  await assert.rejects(sync.foldReviewed(key));
  assert.equal(google.live().length,3);
  event.etag=old;
  await sync.foldReviewed(key);
  event.status='confirmed'; event.etag='restored';
  await sync.push();await sync.push();
  assert.equal(google.live().length,3);
});

test('새 재안내는 앱과 같은 기준으로 대표만 등록하고 다른 발신자와 개별 수정은 분리한다',async()=>{
  const {sync,box,google}=fixture();
  const a=box.tasks[0];
  a.noteId='original';
  for(const [id,sender] of [['original','가상 교무'],['repeat','가상 교무'],['other','가상 연구']]){
    box.notes.set(id,{id,verified:true,sender,datetime:'2026-12-01 10:00',attachments:[]});
  }
  await sync.push();
  const b=structuredClone(box.tasks[0]);
  b.id=uuid(19); b.noteId='repeat';b.title='[재안내] '+b.title;
  const c=structuredClone(b);c.id=uuid(20);c.noteId='other';
  box.tasks.push(b,c);
  await sync.push();await sync.push();
  assert.equal(google.live().length,3);
  assert.equal(box.tasks.filter(t=>t.noteId).length,3);
  box.tasks.find(t=>t.id===b.id).dates[0].date='2027-01-05';
  await sync.push();await sync.push();
  assert.equal(google.live().length,4);
  assert.equal(sync.view().conflicts.length,0);
});

async function restorePC(t, previous) {
  const ctx = setup([],true);
  const {box,dir,sync} = ctx;
  t.after(() => {
    clearTimeout(sync.timer);
    fs.rmSync(dir,{recursive:true,force:true});
  });
  box.defaultInbox = path.join(dir,'inbox');
  box.ruleSeed = path.join(dir,'rules.md');
  fs.writeFileSync(box.ruleSeed,'# 가상 기준');
  await box.init();
  if (previous) {
    sync.fetch = previous.google.fetchImpl;
    sync.state.connected = false;
    sync.state.since = '2027-01-01';
  }
  return ctx;
}

test('새 PC에 복원하고 같은 계정을 연결하면 과거 업무와 동명 일정, 백업 이후 일정을 각각 한 번만 유지한다',async t=>{
  const pc = await restorePC(t);
  const {box,sync,google}=pc;
  const first=await box.create({title:'가상 회의',due:'2026-12-24',memo:'원본 메모'});
  await box.create({title:'가상 회의',due:'2026-12-24'});
  await sync.push();
  const {buffer}=await box.createBackup();
  await box.create({title:'나중에 추가',due:'2027-01-05'});
  await sync.push();
  const other=await restorePC(t,pc);
  await other.box.restoreBackup(buffer);
  other.sync.state.connected=true;
  google.db.writes=[];
  await other.sync.push();
  await other.sync.push();
  assert.equal(other.box.tasks.length,3);
  assert.equal(other.box.tasks.find(task=>task.id===first.id).memo,'원본 메모');
  assert.equal(google.live().length,3);
  assert.deepEqual(google.db.writes,[]);
});

test('연결 이력이 있는 PC에서 과거 백업을 복원해도 백업 이후 일정을 삭제하지 않는다',async t=>{
  const {box,sync,google}=await restorePC(t);
  await box.create({title:'기존 일정',due:'2026-12-24'});
  await sync.push();
  const {buffer}=await box.createBackup();
  await box.create({title:'나중에 추가',due:'2026-12-26'});
  await sync.push();
  google.db.writes=[];
  await box.restoreBackup(buffer);
  await sync.push();
  await sync.push();
  assert.equal(google.live().length,2);
  assert.equal(box.tasks.length,2);
  assert.deepEqual(google.db.writes,[]);
});

test('구글에서 직접 만든 일정은 새 PC에서 원래 업무에 연결하고 휴대폰 수정과 메모를 보존한다',async t=>{
  const pc=await restorePC(t);
  await pc.sync.push();
  const cal=pc.google.db.calendars[pc.sync.state.calendars.work];
  cal.events.phone={id:'phone',summary:'연수',etag:'1',start:{date:'2027-01-03'},end:{date:'2027-01-04'}};
  await pc.sync.push();
  await pc.box.commit(pc.box.tasks.map(task=>({...task,memo:'이전 PC 메모'})));
  const {buffer}=await pc.box.createBackup();
  Object.assign(cal.events.phone,{summary:'연수 변경',etag:'2'});
  const other=await restorePC(t,pc);
  await other.box.restoreBackup(buffer);
  other.sync.state.connected=true;
  pc.google.db.writes=[];
  await other.sync.push();
  await other.sync.push();
  assert.equal(other.box.tasks.length,1);
  assert.equal(other.box.tasks[0].memo,'이전 PC 메모');
  assert.equal(other.sync.view().conflicts.length,1);
  assert.equal(cal.events.phone.summary,'연수 변경');
  assert.deepEqual(pc.google.db.writes,[]);
});

test('연결을 끊고 복원한 뒤 재시작해도 이전 삭제 판단을 재사용하지 않는다',async t=>{
  const {sync,box,google,dir}=await restorePC(t);
  await box.create({title:'기존 일정',due:'2026-12-24'});
  await sync.push();
  const {buffer}=await box.createBackup();
  await box.create({title:'복원 전 일정',due:'2026-12-25'});
  await sync.push();
  await sync.disconnect();
  await assert.rejects(box.restoreBackup(Buffer.from('bad zip')));
  assert.equal(Object.keys(sync.state.events).length,2);
  await box.restoreBackup(buffer);
  const state=JSON.parse(fs.readFileSync(path.join(dir,'google-calendar.json'),'utf8'));
  assert.deepEqual(state.tokens,{});
  sync.state={...state,connected:true,token:sync.protect(JSON.stringify({refresh_token:'r'}))};
  google.db.writes=[];
  await sync.push();
  await sync.push();
  assert.equal(google.live().length,2);
  assert.equal(box.tasks.length,2);
  assert.deepEqual(google.db.writes,[]);
});

test('복원 중 동기화가 겹치거나 전체 목록 읽기가 실패해도 구글 일정에 쓰지 않는다',async t=>{
  const {sync,box,google}=await restorePC(t);
  await box.create({title:'기존 일정',due:'2026-12-24'});
  await sync.push();
  const {buffer}=await box.createBackup({noteFiles:false});
  await box.create({title:'나중 일정',due:'2026-12-27'});
  await sync.push();
  google.db.writes=[];
  const running=sync.sync();
  await box.restoreBackup(buffer,async()=>{
    assert.equal(sync.running,null);
    assert.equal(sync.restoring,true);
    await sync.sync();
    assert.equal(sync.running,null);
    return true;
  });
  await running;
  google.db.page=google.db.failPage=true;
  await assert.rejects(sync.push(),{status:403});
  assert.equal(box.tasks.length,1);
  google.db.failPage=false;
  await sync.push();
  assert.equal(box.tasks.length,2);
  assert.equal(google.live().length,2);
  assert.deepEqual(google.db.writes,[]);
  await box.remove(box.tasks[0].id);
  await sync.push();
  assert.equal(google.live().length,1,'복원 후 사용자가 직접 삭제하면 정상 반영');
});

test('새 PC에서 일정에 앱 표시가 없어도 구글 일정 ID로 복원한 업무와 연결한다',async t=>{
  const pc=await restorePC(t);
  await pc.box.create({title:'기존 일정',due:'2027-01-24'});
  await pc.sync.push();
  const {buffer}=await pc.box.createBackup();
  const cal=pc.google.db.calendars[pc.sync.state.calendars.work];
  delete Object.values(cal.events)[0].extendedProperties;
  const other=await restorePC(t,pc);
  await other.box.restoreBackup(buffer);
  other.sync.state.connected=true;
  pc.google.db.writes=[];
  await other.sync.push();
  await other.sync.push();
  assert.equal(other.box.tasks.length,1);
  assert.equal(pc.google.live().length,1);
  assert.equal(pc.google.db.writes.filter(([method])=>method==='POST'||method==='DELETE').length,0);
});
