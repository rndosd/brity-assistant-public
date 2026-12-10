'use strict';

(() => {
  const dialog = $('create-dialog');
  const text = $('memo-text');
  const draftKey = 'calendar-memo-draft';
  const flow = { phase: 'editing', draft: null, items: [], request: 0, sourceOpen: true, manualState: 'idle' };
  const today = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const newDraft = value => ({ id: crypto.randomUUID(), text: value, referenceDate: today() });
  const shortDate = value => value ? value.slice(5).replace('-', '/') : '날짜 정하기';
  function dateSummary(item) {
    if (item.kind === '기한 없음') return '기한 없음';
    const day = item.kind === '기간' ? `${shortDate(item.date)}~${shortDate(item.end)}` : shortDate(item.date);
    return [day, item.kind === '까지' ? '마감' : item.kind === '기간' ? '기간' : '일정', item.time].filter(Boolean).join(' ');
  }
  function remember() {
    if (!flow.draft) return;
    try {
      if (flow.draft?.text.trim()) localStorage.setItem(draftKey, JSON.stringify(flow.draft));
      else localStorage.removeItem(draftKey);
    } catch {}
  }
  function setPhase(phase) {
    flow.phase = phase;
    const saving = phase === 'saving' || flow.manualState === 'saving';
    dialog.dataset.createSaving = String(saving);
    const busy = phase === 'polishing' || saving;
    const reviewing = flow.items.length > 0;
    text.disabled = phase === 'saving';
    $('memo-source').hidden = reviewing && !flow.sourceOpen;
    $('memo-edit-source').hidden = !reviewing;
    $('memo-edit-source').disabled = busy;
    $('memo-edit-source').textContent = flow.sourceOpen ? '원문 접기' : '원문 고치기';
    $('memo-edit-source').setAttribute('aria-expanded', String(flow.sourceOpen));
    $('memo-polish').hidden = reviewing && !flow.sourceOpen;
    $('memo-polish').disabled = busy || !text.value.trim();
    $('memo-polish').textContent = phase === 'polishing' ? '다듬는 중…' : reviewing ? '다시 다듬기' : 'AI로 다듬기';
    $('memo-register').hidden = phase !== 'review' && phase !== 'saving';
    $('memo-register').disabled = busy || !flow.items.some(item => item.selected);
    $('memo-register').textContent = phase === 'saving' ? '넣는 중…' : '달력에 넣기';
    $('memo-close').disabled = saving;
    $('create-cancel').disabled = saving;
    $('create-mode-memo').disabled = saving;
    $('create-mode-direct').disabled = saving;
    $('memo-preview').hidden = !reviewing;
    $('memo-result-heading').hidden = !reviewing;
    dialog.setAttribute('aria-busy', String(busy));
    for (const card of $('memo-preview').children) updateCard(card);
  }
  function updateCard(card) {
    const item = flow.items[Number(card.dataset.index)];
    if (!item) return;
    const busy = flow.phase === 'saving' || flow.phase === 'polishing' || flow.manualState === 'saving';
    for (const input of card.querySelectorAll('input,select,textarea,button')) input.disabled = busy;
    for (const input of card.querySelectorAll('[data-field]')) input.disabled = busy || !item.selected;
    card.querySelector('[data-field="date"]').disabled ||= item.kind === '기한 없음';
    card.querySelector('[data-field="end"]').disabled ||= item.kind !== '기간';
    card.querySelector('[data-field="time"]').disabled ||= item.kind === '기한 없음';
    card.querySelector('[data-field="end"]').closest('label').hidden = item.kind !== '기간';
    card.querySelector('.memo-date-toggle').textContent = dateSummary(item);
    card.querySelector('.memo-date-toggle').disabled = busy || !item.selected;
    card.classList.toggle('memo-excluded', !item.selected);
  }
  function field(parent, labelText, name, control) {
    const label = element('label', 'field', labelText);
    control.dataset.field = name;label.append(control);parent.append(label);
    return control;
  }
  function openDates(card, open) {
    for (const other of $('memo-preview').children) {
      const show = other === card && open;
      other.querySelector('.memo-proposal-dates').hidden = !show;
      other.querySelector('.memo-date-toggle').setAttribute('aria-expanded', String(show));
    }
  }
  function drawPreview() {
    const cards = flow.items.map((item, index) => {
      const card = element('div', 'memo-proposal');card.dataset.index = String(index);
      const head = element('div', 'memo-proposal-head');
      const check = element('input');check.type = 'checkbox';check.checked = item.selected;
      check.setAttribute('aria-label', `${index + 1}번 업무 넣기`);
      check.addEventListener('change', () => { item.selected = check.checked;setPhase('review'); });
      const title = element('input', 'memo-title');title.dataset.field = 'title';
      title.setAttribute('aria-label', `${index + 1}번 업무 제목`);
      title.value = item.title;title.maxLength = 180;title.required = true;
      const toggle = button('memo-date-toggle', dateSummary(item));
      toggle.setAttribute('aria-label', `${index + 1}번 업무 날짜 고치기`);
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-controls', `memo-dates-${index}`);
      const row = element('div', 'memo-proposal-dates');row.id = `memo-dates-${index}`;row.hidden = true;
      toggle.addEventListener('click', () => openDates(card, row.hidden));
      head.append(check, title, toggle);card.append(head);
      const kind = field(row, '날짜 지정', 'kind', element('select'));
      for (const [value, label] of [['까지','마감'],['그날','일정'],['기간','기간'],['기한 없음','기한 없음']]) {
        const option = element('option', null, label);option.value = value;kind.append(option);
      }
      kind.value = item.kind;
      const date = field(row, '날짜', 'date', element('input'));date.type = 'date';date.min = '0001-01-01';date.max = '9999-12-31';date.required = true;date.value = item.date || '';
      const end = field(row, '끝 날짜', 'end', element('input'));end.type = 'date';end.min = item.date || '0001-01-01';end.max = '9999-12-31';end.required = true;end.value = item.end || '';
      const time = field(row, '시간·교시', 'time', element('input'));time.maxLength = 12;time.placeholder = '선택';time.value = item.time;
      card.append(row);
      if (item.note) card.append(element('p', 'memo-check-note', item.note));
      card.addEventListener('input', event => {
        const name = event.target.dataset.field;if (!name) return;
        item[name] = event.target.value;
        if (name === 'kind') {
          if (item.kind === '기한 없음') { item.date = null;item.end = null;item.time = '';date.value = '';end.value = '';time.value = ''; }
          else if (item.kind !== '기간') { item.end = null;end.value = ''; }
        }
        end.min = date.value || '0001-01-01';updateCard(card);
      });
      return card;
    });
    $('memo-preview').replaceChildren(...cards);flow.sourceOpen = false;setPhase('review');
  }
  function setMode(requested, rememberMode = true) {
    if (flow.phase === 'saving' || flow.manualState === 'saving') return;
    let mode = requested;
    if (mode === 'last') {
      try { mode = localStorage.getItem('calendar-create-mode') || 'memo'; } catch { mode = 'memo'; }
    }
    mode = mode === 'direct' ? 'direct' : 'memo';
    dialog.dataset.createMode = mode;
    $('memo-form').hidden = mode !== 'memo';
    $('create-form').hidden = mode !== 'direct';
    for (const candidate of ['memo', 'direct']) {
      const tab = $('create-mode-' + candidate);
      const selected = mode === candidate;
      tab.setAttribute('aria-selected', String(selected));tab.tabIndex = selected ? 0 : -1;
    }
    if (rememberMode) try { localStorage.setItem('calendar-create-mode', mode); } catch {}
  }
  window.prepareCreateDialog = requested => {
    let saved;try { saved = JSON.parse(localStorage.getItem(draftKey)); } catch {}
    flow.draft = saved && typeof saved.text === 'string' && saved.text.length <= 4000 && typeof saved.id === 'string' && typeof saved.referenceDate === 'string' ? saved : newDraft('');
    text.value = flow.draft.text;flow.items = [];flow.request++;flow.sourceOpen = true;
    $('memo-preview').replaceChildren();setMessage('memo-status', '');setPhase('editing');
    $('memo-reference').textContent = `날짜 기준 ${flow.draft.referenceDate}`;
    setMode(requested);
  };
  window.setCreateMode = setMode;
  window.setCreateSaving = saving => { flow.manualState = saving ? 'saving' : 'idle';setPhase(flow.phase); };
  for (const mode of ['memo', 'direct']) {
    const tab = $('create-mode-' + mode);
    tab.addEventListener('click', () => setMode(mode));
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const target = event.key === 'Home' ? 'memo' : event.key === 'End' ? 'direct' : mode === 'memo' ? 'direct' : 'memo';
      setMode(target);$('create-mode-' + target).focus();
    });
  }
  $('memo-edit-source').addEventListener('click', () => {
    flow.sourceOpen = !flow.sourceOpen;setPhase(flow.phase);
    if (flow.sourceOpen) text.focus();
  });
  text.addEventListener('input', () => {
    flow.request++;flow.draft = newDraft(text.value);flow.items = [];flow.sourceOpen = true;
    $('memo-preview').replaceChildren();setPhase('editing');remember();
    $('memo-reference').textContent = `날짜 기준 ${flow.draft.referenceDate}`;
    setMessage('memo-status', '');
  });
  $('memo-polish').addEventListener('click', async () => {
    if (flow.phase === 'polishing' || flow.phase === 'saving' || flow.manualState === 'saving' || $('memo-form').hidden || !text.value.trim()) return;
    const request = ++flow.request;const draft = { ...flow.draft, text: text.value };
    remember();flow.items = [];$('memo-preview').replaceChildren();setPhase('polishing');
    setMessage('memo-status', '다듬는 중입니다. 달력에는 아직 넣지 않습니다.');
    try {
      const result = await api.memoPolish(draft);
      if (request !== flow.request || !dialog.open) return;
      flow.items = result.items.map(item => ({ ...item, selected: true }));drawPreview();
      setMessage('memo-status', flow.items.length ? '업무 후보를 고쳐 보고, 달력에 넣을 것만 골라 주세요.' : '업무 후보를 찾지 못했습니다. 메모는 남아 있으니 편하게 이어 적어 주세요.');
    } catch (error) {
      if (request === flow.request && dialog.open) { setPhase('editing');setMessage('memo-status', error.message, true); }
    }
  });
  $('memo-register').addEventListener('click', async () => {
    if (flow.phase !== 'review' || flow.manualState === 'saving' || $('memo-form').hidden) return;
    const invalid = [...$('memo-preview').querySelectorAll('input,select,textarea')].find(input => !input.checkValidity());
    if (invalid) openDates(invalid.closest('.memo-proposal'), true);
    if (!$('memo-form').reportValidity()) return;
    const items = flow.items.filter(item => item.selected).map(({ selected, ...item }) => item);
    if (!items.length) return;
    setPhase('saving');setMessage('memo-status', '');
    try {
      const tasks = await api.memoRegister({ draft: flow.draft, items });
      flow.draft = newDraft('');text.value = '';flow.items = [];remember();
      dialog.close();
      notice(`${tasks.length}개 업무를 달력에 넣었습니다.`);

    } catch (error) { setPhase('review');setMessage('memo-status', error.message, true); }
  });
  // 채팅(MCP)에서 보낸 할 일은 사용자가 그 채팅에서 정해 보낸 것이라 확인 창 없이 바로 달력에 넣고,
  // 잠깐 “되돌리기”를 보여 준다(12/10 사용자 “어차피 정해서 오는거니깐”).
  const aiAdded = { tasks: [], timer: null };
  let taking = null;
  function hideAiAdded() {
    if ($('ai-added').matches(':hover, :focus-within')) { aiAdded.timer = setTimeout(hideAiAdded, 1000); return; }
    aiAdded.tasks = [];
    $('ai-added').hidden = true;
  }
  function lessonNotice(lessons) {
    if (!lessons.length) return '';
    const first = lessons[0];
    const day = `${Number(first.date.slice(5, 7))}/${Number(first.date.slice(8))} ${first.period}교시`;
    const what = first.memo && first.files ? '메모와 자료' : first.files ? '자료' : '메모';
    return lessons.length > 1 ? `AI가 ${day} 외 ${lessons.length - 1}개 수업에 메모·자료를 남겼어요.` : `AI가 ${day} 수업에 ${what}를 남겼어요.`;
  }
  function showAiAdded({ batches: results, lessons }) {
    if (lessons.length) { redraw(); notice(lessonNotice(lessons) + (lessons.some(item => item.skipped) ? ' 찾지 못한 파일은 연결하지 않았어요.' : '')); }
    const tasks = results.flatMap(result => result.tasks);
    const skipped = results.reduce((sum, result) => sum + result.skipped, 0);
    if (!tasks.length && !skipped) return;
    redraw();
    if (!tasks.length) { notice(`AI가 보낸 업무 ${skipped}개는 이미 달력에 있어 넣지 않았어요.`); return; }
    clearTimeout(aiAdded.timer);
    aiAdded.tasks = aiAdded.tasks.concat(tasks);
    const count = aiAdded.tasks.length;
    $('ai-added-message').textContent = (count > 1 ? `AI가 ‘${aiAdded.tasks[0].title}’ 외 ${count - 1}개를 달력에 넣었어요`
      : `AI가 ‘${aiAdded.tasks[0].title}’ 업무를 달력에 넣었어요`) + (skipped ? ` · 이미 있는 ${skipped}개는 뺐어요` : '');
    $('ai-added-undo').disabled = false;
    $('ai-added').hidden = false;
    aiAdded.timer = setTimeout(hideAiAdded, 15000);
  }
  function takeAiTasks() {
    if (taking || document.hidden || state.snapshot?.showExternalAiWork === false) return taking;
    taking = api.aiInboxTake().then(showAiAdded).catch(() => {}).finally(() => { taking = null; });
    return taking;
  }
  $('ai-added-undo').addEventListener('click', async () => {
    const tasks = aiAdded.tasks;
    if (!tasks.length) return;
    $('ai-added-undo').disabled = true;
    clearTimeout(aiAdded.timer);
    let left = 0;
    for (const task of tasks) await api.remove(task.id).catch(() => { left++; });
    aiAdded.tasks = [];
    $('ai-added').hidden = true;
    redraw();
    notice(left ? `${tasks.length - left}개를 뺐어요. ${left}개는 빼지 못했어요.` : `AI가 넣은 업무 ${tasks.length}개를 뺐어요.`);
  });
  setInterval(takeAiTasks, 5000);
  document.addEventListener('visibilitychange', takeAiTasks);
  window.takeAiTasks = takeAiTasks;
  $('memo-form').addEventListener('submit', event => event.preventDefault());
  $('memo-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (flow.phase === 'saving' || flow.manualState === 'saving') event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    flow.request++;flow.phase = 'editing';
    remember();
  });
})();
