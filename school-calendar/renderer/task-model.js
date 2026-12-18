'use strict';

// 업무 한 건의 분류 구조. 저장(store.js)과 화면(app.js)이 함께 쓴다.
// 유형: 할 일 / 알아 둘 것 / 없음. 날짜 0~3개, 날짜마다 짧은 이름과 까지(□)·그날(●).
const taskModel = (() => {
  const TYPES = ['할 일', '알아 둘 것', '없음'];
  // 기간(━): 시작일~끝일. 여러 날 이어지는 행사·운영(○○ 주간, 수련회). 끝낼 □는 없다.
  const DATE_KINDS = ['까지', '그날', '기간'];
  const MAX_DATES = 3;
  // 담당 조건과 정확한 목적지를 한 줄에 보존한다. 편집 입력과 저장도 같은 상한을 쓴다.
  const LABEL_MAX = 64;


  const TIME_MAX = 12;
  const TIME_QUOTE_MAX = 120;

  function cleanTime(value) {
    return (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, TIME_MAX).trim();
  }

  function validDate(value) {
    if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\d$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(+date) && date.toISOString().slice(0, 10) === value;
  }

  function cleanLabel(value, fallback) {
    const text = (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f]+/g, ' ').trim();
    return (text || fallback || '').slice(0, LABEL_MAX).trim();
  }

  // 들어온 날짜 목록을 정리한다. strict이면 틀린 값에서 멈추고, 아니면 틀린 줄은 버린다(AI 답).
  function normalizeDates(list, fallbackLabel, strict = false) {
    if (!Array.isArray(list)) {
      if (strict) throw new Error('dates');
      return [];
    }
    const result = [];
    for (const item of list) {
      const ok = item && validDate(item.date) && DATE_KINDS.includes(item.kind);
      if (!ok) {
        if (strict) throw new Error('dates');
        continue;
      }
      // 기간: date가 시작, end가 끝(시작보다 뒤). AI가 끝을 틀리게 주면 시작일 하루(그날)로 남긴다.
      let kind = item.kind;
      const spans = kind === '기간' && validDate(item.end) && item.end > item.date;
      if (kind === '기간' && !spans) {
        if (strict) throw new Error('dates');
        kind = '그날';
      }
      const entry = { date: item.date, label: cleanLabel(item.label, fallbackLabel), kind, ...(spans && { end: item.end }) };
      if (!entry.label) {
        if (strict) throw new Error('label');
        continue;
      }
      const shortLabel = typeof item.shortLabel === 'string' ? item.shortLabel.replace(/[\u0000-\u001f]+/g, ' ').trim() : '';
      if (shortLabel && shortLabel.length < entry.label.length) entry.shortLabel = shortLabel;
      const scope = typeof item.shortScope === 'string' ? item.shortScope.trim() : '';
      if (scope && (entry.shortLabel || entry.label).startsWith(scope + ' ')) entry.shortScope = scope;
      if (entry.kind === '까지') entry.done = item.done === true;

      else if (entry.kind === '그날' && item.done === true) entry.done = true;
      // 받은 날에 놓은 기한 없는 할 일(코드가 채움, store.withReceivedDay)은 표시를 지킨다.
      if (entry.kind === '그날' && item.received === true) entry.received = true;



      const cleanQuote = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, TIME_QUOTE_MAX) : '';
      const time = strict || item.timeSource === 'ai' ? cleanTime(item.time) : '';
      if (time) entry.time = time;
      if (time && item.timeSource === 'ai') {
        entry.timeSource = 'ai';
        const quote = cleanQuote(item.timeQuote);
        if (quote) entry.timeQuote = quote;
      }
      const suggested = !time && item.timeSuggest && typeof item.timeSuggest === 'object' ? cleanTime(item.timeSuggest.time) : '';
      if (suggested) entry.timeSuggest = { time: suggested, quote: cleanQuote(item.timeSuggest.quote) };
      // 같은 날의 마감도 업무 이름이나 시각이 다르면 각각 저장한다.
      if (result.some(other => other.date === entry.date && other.kind === entry.kind &&
        (entry.kind !== '까지' || (other.label === entry.label && other.time === entry.time)))) continue;
      result.push(entry);
    }
    if (strict && result.length > MAX_DATES) throw new Error('dates');
    // 넷 이상이면 가까운 셋만 남긴다.
    return result.sort((a, b) => a.date.localeCompare(b.date)).slice(0, MAX_DATES);
  }

  // 날짜 한 줄의 마지막 날. 기간이면 끝일, 아니면 그날.
  function lastDay(entry) {
    return entry.kind === '기간' && entry.end ? entry.end : entry.date;
  }

  function isLegacy(task) {
    return !!task && !TYPES.includes(task.type) && typeof task.category === 'string';
  }

  // 옛 구조(category·kind·due·done)를 새 구조로 옮긴다. UI-수정안 6절.
  function fromLegacy(task) {
    if (!isLegacy(task)) return task;
    const { category, kind, due, done, privacyHold, ...rest } = task;
    const label = cleanLabel(task.title, '업무');
    let type = '할 일';
    let dates = [];
    if (category === '인사') type = '없음';
    else if (category === '참고') {
      type = '알아 둘 것';
      if (validDate(due)) dates = [{ date: due, label, kind: '그날' }];
    } else if (validDate(due)) {
      dates = [kind === '참석' ? { date: due, label, kind: '그날' } : { date: due, label, kind: '까지', done: done === true }];
    }
    return {
      ...rest, type, dates,
      done: type === '할 일' && !dates.length ? done === true : false,
      reply: category === '할 일' && kind === '회신', replied: false, uncertain: false
    };
  }

  // AI 답을 새 구조로 바꾼다. 새 형식(type·dates)과 옛 형식(category·kind·due)을 모두 받는다.
  function fromResult(result, fallbackTitle) {
    if (!result || typeof result !== 'object') throw new Error('result');
    const title = typeof result.title === 'string' && result.title.trim() ? result.title.trim().replace(/[\r\n]+/g, ' ').slice(0, 180) : fallbackTitle;
    const summary = typeof result.summary === 'string' ? result.summary.trim().slice(0, 4000) : '';
    if (TYPES.includes(result.type)) {
      let scopeNeedsReview = false;
      const inputDates = result.type !== '없음' && Array.isArray(result.dates) ? result.dates : [];
      const labeledDates = inputDates.map(entry => {
        if (typeof entry?.appliesTo !== 'string') return entry;
        const scope = entry.appliesTo.replace(/[\u0000-\u001f]+/g, ' ').trim();
        if (!scope) return entry;
        const withScope = (who, text) => text === who || text.startsWith(who + ' ') ? text : who + ' ' + text;
        const action = cleanLabel(entry.label, title);
        const label = withScope(scope, action);
        const compactScope = typeof entry.shortScope === 'string' ? entry.shortScope.trim() : '';
        const who = compactScope && compactScope.length < scope.length ? compactScope : scope;
        const brief = (typeof entry.shortLabel === 'string' && entry.shortLabel.trim()) || action;
        const bare = brief.startsWith(scope + ' ') ? brief.slice(scope.length + 1) : brief;
        const shortLabel = withScope(who, bare);
        if (label.length > LABEL_MAX) {
          // 긴 대상 설명 때문에 끝의 행동이 잘리면 기존 이름을 유지하고 확인을 요청한다.
          scopeNeedsReview = true;
          return { ...entry, shortLabel, shortScope: who };
        }
        return { ...entry, label, shortLabel, shortScope: who };
      });
      const dates = normalizeDates(labeledDates, title);
      // 버린 날짜가 있으면 선생님이 확인하도록 표시한다.
      const dropped = result.type !== '없음' && Array.isArray(result.dates) && dates.length < Math.min(result.dates.length, MAX_DATES);
      return { type: result.type, title, summary, dates, reply: result.reply === true, uncertain: result.uncertain === true || dropped || scopeNeedsReview };
    }
    if (['할 일', '참고', '인사'].includes(result.category)) {
      if (result.due !== null && result.due !== undefined && result.due !== '' && !validDate(result.due)) throw new Error('due');
      const moved = fromLegacy({ category: result.category, kind: result.kind, due: validDate(result.due) ? result.due : null, title, done: false });
      return { type: moved.type, title, summary, dates: moved.dates, reply: moved.reply, uncertain: false };
    }
    throw new Error('result');
  }



  // 재안내 문구만 떼고 대상, 장소, 기한, 담당 조건은 비교에 남긴다.
  // 원문 대조가 끝난 단일 날짜만 연결한다. 업무를 따로 고치면 이전 판정은 만료된다.
  function noticeBasis(task) {
    const e = task.dates?.[0];
    if (!e || task.dates.length !== 1 || !task.noteId || task.type !== '할 일' ||
        task.candidate || task.repeat || !checkable(e)) return null;
    return JSON.stringify([task.noteId,task.title,e.date,e.kind,e.time,e.label,!!e.received]);
  }
  function reviewedLeader(task) {
    const group=task?.noticeGroup;
    return group?.leader && group.basis && noticeBasis(task)===group.basis ? group.leader : null;
  }
  function linkReviewedNotices(tasks,leader) {
    const first=tasks[0]?.dates?.[0];
    if (tasks.length<2 || !tasks.some(t=>t.id===leader) ||
        new Set(tasks.map(t=>t.noteId)).size!==tasks.length ||
        tasks.some(t=>!noticeBasis(t) || t.dates[0].date!==first.date ||
          t.dates[0].kind!==first.kind || t.dates[0].time!==first.time ||
          !!t.dates[0].received!==!!first.received || !!t.dates[0].done!==!!first.done))
      throw new Error('원문과 업무 날짜를 다시 확인해 주세요.');
    return tasks.map(t=>({...t,revision:t.revision+1,noticeGroup:{leader,basis:noticeBasis(t)}}));
  }

  function sameNotice(a,b,left,right) {
    if (!!a.done !== !!b.done || a.date !== b.date || a.kind !== b.kind || (a.end || '') !== (b.end || '') ||
        (a.time || '') !== (b.time || '') || !!a.received !== !!b.received ||
        (a.timeSuggest?.time || '') !== (b.timeSuggest?.time || '')) return false;
    const leader=reviewedLeader(left), other=reviewedLeader(right);
    if (leader || other) return !!leader && leader===other && left.id!==right.id &&
      left.noteState==='available' && right.noteState==='available';
    const key = text => String(text || '').normalize('NFC').toLowerCase()
      .replace(/^(?:\s*(?:re|fw|fwd)\s*:\s*)+/i,'')
      .replace(/[\[(]\s*(?:다시\s*안내|재안내|알림|안내|재공지|공지|독촉|리마인드|협조\s*요청)\s*[\])]/g,'')
      .replace(/^(?:재\s*안내|다시\s*안내|재공지|독촉|리마인드)(?:\s*[:：-]\s*|\s+)/,'')
      .replace(/\s+/g,'').replace(/(?:드립니다|합니다|입니다|바랍니다)[.!]*$/,'')
      .replace(/(?:다시안내|재안내|재공지|독촉|리마인드|안내|알림|요청)[.!]*$/,'')
      .replace(/학교생활기록부|생활기록부/g,'학생부')
      .replace(/이수(?:자|내역)(?=학생부)/g,'이수')
      .replace(/학생부(?:기재|입력)$/,'학생부기재')
      .replace(/[.!]+$/,'');
    const x = key(a.label), y = key(b.label);
    if (!x || x !== y) return false;
    if (!left && !right) return true;
    // 같은 이름의 수동 업무나 다른 발신자의 '명단 제출'을 함께 끝내지 않는다.
    if (!left?.noteId || !right?.noteId || left.noteId === right.noteId ||
        left.noteState !== 'available' || right.noteState !== 'available' ||
        !left.sender?.trim() || left.sender.trim() !== right.sender?.trim() ||
        left.type !== right.type || left.candidate || right.candidate ||
        !!left.referenceSeen !== !!right.referenceSeen || !!left.pinned !== !!right.pinned ||
        !!left.reply !== !!right.reply || left.repeat || right.repeat) return false;
    const title = key(left.title);
    return !!title && title === key(right.title);
  }

  function checkable(entry) {
    return entry?.kind === '까지' || entry?.kind === '그날';
  }

  // 체크할 수 있는 칸 목록. 까지·그날 날짜마다 하나, 날짜 없는 할 일은 업무 전체에 하나.
  function boxes(task) {
    if (task.type !== '할 일') return [];
    const dated = (task.dates || []).map((entry, index) => ({ index, entry })).filter(({ entry }) => checkable(entry))
      .map(({ index, entry }) => ({ index, done: entry.done === true }));
    if (dated.length || (task.dates || []).length) return dated;
    return [{ index: null, done: task.done === true }];
  }

  function finished(task) {
    const list = boxes(task);
    return list.length > 0 && list.every(box => box.done);
  }

  // 상시(pinned): 선생님이 직접 켠 할 일. 남은 □가 있는 동안 목록 맨 위 "상시" 묶음에 늘 보인다.
  function isPinned(task) {
    return task.pinned === true && task.type === '할 일' && !finished(task);
  }

  // 상시 줄에 붙일 기준 날짜: 남은 까지 가운데 가장 이른 것, 없으면 오늘 뒤의 가장 이른 그날.
  function pinnedDue(task, today) {
    const dates = (task.dates || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    return dates.find(entry => entry.kind === '까지' && !entry.done) || dates.find(entry => lastDay(entry) >= today) || null;
  }

  // "이영덕 외 48" → 49, "홍길동" → 1, 알 수 없으면 null.
  function recipientCount(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const goe = value.trim().match(/^수신자\s*\(\s*부서\s*:\s*\d+\s*,\s*수신인\s*:\s*(\d+)\s*\)/u);
    if (goe) return Number(goe[1]) || null;
    const more = value.match(/외\s*(\d+)\s*명?/);
    if (more) return Number(more[1]) + 1;
    return value.split(/[,;]/).map(part => part.trim()).filter(Boolean).length || null;
  }



  const REPEAT_EVERY = ['week', '2weeks', 'month'];
  const REPEAT_MAX = 60;
  const REPEAT_WEEKDAYS = '일월화수목금토';

  function utc(value) {
    return new Date(`${value}T00:00:00.000Z`);
  }
  function dayKey(date) {
    return date.toISOString().slice(0, 10);
  }
  function addDays(value, days) {
    const date = utc(value);
    date.setUTCDate(date.getUTCDate() + days);
    return dayKey(date);
  }
  function monthLast(year, month) {
    return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  }

  // 학기 끝: 3~8월이면 8월 31일, 9~12월이면 다음 해 2월 말, 1~2월이면 그해 2월 말.
  function semesterEnd(start) {
    const year = Number(start.slice(0, 4));
    const month = Number(start.slice(5, 7));
    if (month >= 3 && month <= 8) return `${year}-08-31`;
    const endYear = month >= 9 ? year + 1 : year;
    return `${endYear}-02-${String(monthLast(endYear, 1)).padStart(2, '0')}`;
  }

  // 첫 회차부터 끝 날짜까지의 회차 날짜. 매월 31일처럼 없는 날은 그 달 마지막 날로 한다.
  function repeatDates(every, start, until, skip = []) {
    if (!REPEAT_EVERY.includes(every) || !validDate(start) || !validDate(until) || until < start) return [];
    const skipped = new Set(skip);
    const result = [];
    const first = utc(start);
    for (let step = 0; result.length < REPEAT_MAX; step++) {
      let value;
      if (every === 'month') {
        const year = first.getUTCFullYear();
        const month = first.getUTCMonth() + step;
        const date = new Date(Date.UTC(year, month, 1));
        date.setUTCDate(Math.min(first.getUTCDate(), monthLast(date.getUTCFullYear(), date.getUTCMonth())));
        value = dayKey(date);
      } else {
        value = addDays(start, step * (every === '2weeks' ? 14 : 7));
      }
      if (value > until) break;
      if (!skipped.has(value)) result.push(value);
    }
    return result;
  }

  // 화면 이름: "매주 목", "격주 목", "매월 19일".
  function repeatLabel(every, start) {
    if (!validDate(start)) return '';
    if (every === 'month') return `매월 ${Number(start.slice(8, 10))}일`;
    const weekday = REPEAT_WEEKDAYS[utc(start).getUTCDay()];
    return every === '2weeks' ? `격주 ${weekday}` : every === 'week' ? `매주 ${weekday}` : '';
  }

  // 반복할 수 있는 업무: 할 일, 날짜 하나, 기간이 아님.
  function manualLoose(task, entry) {
    return task.type === '할 일' && !task.noteId && !task.chatSource && entry?.kind === '그날' && entry.received === true;
  }

  function canRepeat(task) {
    return !!task && task.type === '할 일' && !task.candidate && Array.isArray(task.dates) && task.dates.length === 1 && task.dates[0].kind !== '기간' && !manualLoose(task, task.dates[0]);
  }

  function priorityLevel(task) {
    if (Number.isInteger(task?.importance) && task.importance >= 0 && task.importance <= 2) return task.importance;
    return task?.important === true ? 2 : 0;
  }

  return { reviewedLeader, linkReviewedNotices, sameNotice, priorityLevel, TYPES, DATE_KINDS, MAX_DATES, LABEL_MAX, TIME_MAX, REPEAT_EVERY, REPEAT_MAX, cleanTime, validDate, normalizeDates, lastDay, isLegacy, fromLegacy, fromResult, checkable, boxes, finished, isPinned, pinnedDue, recipientCount, addDays, semesterEnd, repeatDates, repeatLabel, canRepeat, manualLoose };
})();

if (typeof module !== 'undefined') module.exports = taskModel;
