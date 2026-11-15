'use strict';




const FORM = {
  action: '', // https://docs.google.com/forms/d/e/<폼 ID>/formResponse
  message: '', // entry.<번호> — 의견(긴 답변)
  info: '' // entry.<번호> — 앱 정보(짧은 답변)
};

const MAX_MESSAGE = 2000;

function feedbackAvailable(form = FORM) {
  return /^https:\/\/docs\.google\.com\/forms\/d\/e\/[\w-]+\/formResponse$/.test(form.action) && /^entry\.\d+$/.test(form.message) && /^entry\.\d+$/.test(form.info);
}

async function sendFeedback(message, info, { form = FORM, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const text = String(message ?? '').trim();
  if (!text) throw new Error('empty');
  const body = new URLSearchParams({ [form.message]: text.slice(0, MAX_MESSAGE), [form.info]: String(info ?? '').slice(0, 300) });
  const response = await fetchImpl(form.action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  return true;
}

module.exports = { FORM, MAX_MESSAGE, feedbackAvailable, sendFeedback };
