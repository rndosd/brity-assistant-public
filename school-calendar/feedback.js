'use strict';




const FORM = {

  action: 'https://docs.google.com/forms/d/e/1FAIpQLSdtAOqZgYJ4d7CRvYItphKuhKTDv3xx1ShnqAa729V6-1IuAA/formResponse',
  message: 'entry.1744634059', // 의견(장문형)
  info: 'entry.1101122569' // 앱 정보(단답형)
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
