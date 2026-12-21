'use strict';

const { app, BrowserWindow, ipcMain, shell, clipboard, safeStorage, dialog, Notification, Menu, Tray } = require('electron');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { CalendarStore, CalendarError } = require('./store');
const { McpShare, MCP_IDENTITIES } = require('./mcp-share');
const { McpClients } = require('./mcp-clients');
const { NoteWork } = require('./note-work');
const { polishReply } = require('./reply-draft');
const { openProjectHandoff, openProjectBatchHandoff, listWorkProjects, findAntigravity, projectAgents } = require('./project-handoff');
const { apiProviders, refineWithProvider, classifierSample } = require('./ai-provider');
const { classificationSource, buildNoteInput, withMaskingContext, noteActions } = require('./note-text');
const claudeCli = require('./claude-cli');
const codexCli = require('./codex-cli');
const { inspectCollector, collectOnce, collectChats, listChatRooms, collectRange, openBrityReply, openGoeOriginal, retryGoeAttachments } = require('./collector-link');
const GOE_NOTE_ID = /^goe_\d{12}_[a-f0-9]{8}$/;
const { buildWorkPrompt } = require('./work-prompt');
const taskModel = require('./renderer/task-model');
const neis = require('./neis');
const updater = require('./updater');
const feedback = require('./feedback');
const { GoogleCalendarSync, identifyDates } = require('./google-calendar');
const CHANGES = require('./CHANGES.json');
const { spawn } = require('node:child_process');

const goeEdition = process.env.SCHOOL_CALENDAR_GOE === '1';
const mcpProduct = goeEdition ? 'goe' : 'brity';
const messenger = {
  appName: '메신저 캘린더',
  ...(goeEdition
    ? { name: 'GOE 메신저', fullName: 'GOE 메신저', editionName: 'GOE 메신저 캘린더', supportsChats: false, noteAction: 'original' }
    : { name: '브리티', fullName: '브리티 메신저', editionName: '브리티 메신저 캘린더', supportsChats: true, noteAction: 'reply' }),
  ...MCP_IDENTITIES[mcpProduct]
};
const launcherName = goeEdition ? 'GOE Messenger Calendar.exe' : 'Brity Messenger Calendar.exe';
const view = path.join(__dirname, 'renderer', 'index.html');
const demo = process.argv.includes('--demo') ? require('./demo') : null;
const appUserModelId = (goeEdition ? 'kr.rndosd.goe-calendar' : 'kr.rndosd.school-calendar') + (demo ? '.sample' : '');
const icoPath = path.join(__dirname, 'assets', 'app.ico');
const dataDir = demo?.dataDir || path.resolve(process.env.SCHOOL_CALENDAR_DATA_DIR || path.join(__dirname, goeEdition ? 'data-goe' : 'data'));
const sourceCollector = goeEdition ? path.join('collector', 'goe') : 'collector';
const defaultInbox = process.env.SCHOOL_CALENDAR_DEFAULT_INBOX_DIR || path.join(__dirname, '..', sourceCollector, 'inbox');
app.setName(messenger.appName);
const profile = path.join(dataDir, 'profile');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

let window;
let ready;
let refreshInterval;
let schoolInterval;
let alertInterval;
let updateInterval;
let draining = false;
let closing = false;
let testingAi = false;
const attachmentSummaryInProgress = new Set();
const attachmentSummaryExtensions = new Set(['.hwpx', '.xlsx', '.pptx', '.pdf']);
const attachmentSummaryFileLimit = 30 * 1024 * 1024;

async function attachmentSummaryDigest(file) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw new CalendarError('저장된 첨부를 찾을 수 없어요.');
  if (stat.size > attachmentSummaryFileLimit) {
    throw new CalendarError('첨부가 너무 커요. 필요한 부분만 새 파일로 저장한 뒤 요약해 주세요.');
  }
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    size += chunk.length;
    if (size > attachmentSummaryFileLimit) throw new CalendarError('첨부가 너무 커요. 필요한 부분만 새 파일로 저장한 뒤 요약해 주세요.');
    hash.update(chunk);
  }
  return hash.digest('hex');
}
const repliesInProgress = new Set();
const pickedProjectFolders = new Set();
let collectorRun;
let messengerNoteRun;
let pausingCollector = false;
let collector = { status: 'idle', managed: false };
let collectorCheckedAt = null;
let activity = null;
let lastImported = null;  // 마지막 쪽지 확인에서 새로 받은 건수
let chatRun = null;
let lastChatCollection = null;
let noteTimer = null;
let chatTimer = null;
let inUseNotified = false;
let rangeImport = null; // { running, done, total, stopping } 지난 쪽지 불러오기 진행
let chatRefreshFailed = false;
let retryTimer = null;
let unverifiedSince = 0;
const lifetime = new AbortController();



const releases = goeEdition
  ? 'https://github.com/rndosd/goe-messenger-calendar/releases'
  : 'https://github.com/rndosd/brity-assistant-public/releases';
const portableRoot = process.env.SCHOOL_CALENDAR_PORTABLE_ROOT ? path.resolve(process.env.SCHOOL_CALENDAR_PORTABLE_ROOT) : null;
const manifestUrl = process.env.SCHOOL_CALENDAR_UPDATE_URL || `${releases}/latest/download/${goeEdition ? 'update-goe.json' : 'update.json'}`;


const updateMirrors = process.env.SCHOOL_CALENDAR_UPDATE_URL ? [] : [`https://rndosd.github.io/calendar/updates/${goeEdition ? 'update-goe.json' : 'update.json'}`];
const updatesEnabled = !demo && !!portableRoot;
let update = { status: 'idle' };
let updateRun = null;
let whatsNew = null;

const UPDATE_EVERY = 60 * 60 * 1000;



const UPDATE_RETRY = 5 * 60 * 1000;
const UPDATE_BLOCKED = '새 판을 받을 서버에 연결하지 못했습니다. 학교망에서는 GitHub 파일 서버가 막혀 있을 수 있습니다. ' +
  '① 집이나 휴대폰 핫스팟 같은 다른 인터넷에서 캘린더를 켜 업데이트하거나, ' +
  '② 다른 PC에서 전체 ZIP을 받아 USB로 옮긴 뒤 캘린더를 종료하고 지금 캘린더 폴더가 있는 곳에 덮어 풀어 주세요(모두 바꾸기). ' +
  '업무·쪽지·설정은 캘린더 폴더 안 calendar-data에 있어 덮어 풀어도 그대로 남습니다.';
let updateFailures = 0;
let updateRetryTimer = null;

function userDownloads() {
  const isolated = process.env.SCHOOL_CALENDAR_DOWNLOADS_DIR;
  if (isolated && path.isAbsolute(isolated)) return path.resolve(isolated);
  if (demo || process.env.SCHOOL_CALENDAR_INBOX_DIR) return undefined;
  try {
    return app.getPath('downloads');
  } catch {
    return undefined;
  }
}

const downloadsDir = userDownloads();
// Shared cards and existing Windows shortcuts use distinct, stable edition names.
const mcpShare = new McpShare(process.env.SCHOOL_CALENDAR_MCP_DIR || path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  demo ? 'MessengerCalendar-MCP-Sample' : 'MessengerCalendar-MCP'
), messenger.editionName, mcpProduct);
const chatActionToken = process.env.SCHOOL_CALENDAR_CHAT_TOKEN;
delete process.env.SCHOOL_CALENDAR_CHAT_TOKEN;
const allowChatSend = process.env.SCHOOL_CALENDAR_CHAT_SEND === '1' && !goeEdition;
delete process.env.SCHOOL_CALENDAR_CHAT_SEND;
let chatActionServer;
const collectorOptions = {
  scriptsDir: path.dirname(defaultInbox),
  goe: goeEdition,
  attachmentFolder: goeEdition && downloadsDir ? path.join(downloadsDir, 'GOE 첨부') : undefined
};
const store = new CalendarStore({
  dataDir, inboxDir: demo?.inboxDir || defaultInbox, inboxOverride: demo?.inboxDir || process.env.SCHOOL_CALENDAR_INBOX_DIR,
  downloadsDir,
  ruleSeed: path.join(__dirname, 'rules-seed.md'),
  automaticDefault: !demo && process.env.SCHOOL_CALENDAR_AUTOMATIC !== '0',
  // 새로 설치하면 AI 연결 전이다. 연결 시험이 성공하면 자동 분류가 켜진다.
  aiDefault: process.env.SCHOOL_CALENDAR_AI_DEFAULT === 'codex' ? 'codex' : 'none'
});
store.onFileTrackingChange = publish;
const chatExecutablePaths = () => ({
  codex: store.settings.codexExecutable || codexCli.installedPath(),
  claude: claudeCli.findClaude(store.settings.claudeExecutable)
});

function hasChatPowerShell() {
  return process.platform === 'win32' && (process.env.PATH || '').split(path.delimiter).some(dir => {
    dir = dir.trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir) || /^[/\\]{2}/.test(dir)) return false;
    try { return fs.statSync(path.join(dir, 'pwsh.exe')).isFile(); } catch { return false; }
  });
}

const manualReply = goeEdition ? null : require('./manual-reply').createManualReply({
  store, edition: mcpProduct, demo: !!demo, publish,
  available: () => !closing && hasChatPowerShell(),
  collector: path.join(collectorOptions.scriptsDir, 'collect-notes.ps1'),
  choose: options => dialog.showOpenDialog(window, options)
});

const chatConnection = demo ? null : new (require('./chat-connection').ChatConnection)({
  folder: mcpShare.root, store, edition: mcpProduct, executables: chatExecutablePaths,
  protect(value) {
    if (!safeStorage.isEncryptionAvailable()) throw new CalendarError('이 Windows 계정에서 연결 정보를 보호할 수 없습니다.');
    return safeStorage.encryptString(value).toString('base64');
  },
  unprotect: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
  start: ({ token, allowSend }) => require('./chat-live').startLive({
    token, store, edition: mcpProduct, todayMeal, publish, allowSend: allowSend && !goeEdition && hasChatPowerShell(),
    collector: path.join(collectorOptions.scriptsDir, 'collect-notes.ps1')
  })
});
let chatRestore;

// 구글의 업무 달력 하나와 동기화. 앱 번호 파일이 없는 판·샘플에서는 숨긴다(google-calendar.js).
const googleCalendar = new GoogleCalendarSync({
  dataDir,
  clientFile: demo ? path.join(dataDir, 'no-google-client.json') : path.join(__dirname, 'google-client.json'),
  protect: text => {
    if (!safeStorage.isEncryptionAvailable()) throw new CalendarError('이 Windows 계정에서 구글 연결 정보를 보호해 저장할 수 없습니다.');
    return safeStorage.encryptString(text).toString('base64');
  },
  unprotect: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
  openExternal: url => shell.openExternal(url),
  store, getTasks: () => store.tasks,
  onChange: () => publish(true)
});
store.identifyDates = (tasks,old) => googleCalendar.state.connected ? identifyDates(tasks,old) : tasks;
store.onCommit = () => googleCalendar.schedule();
const noteWork = new NoteWork({
  bridge: mcpShare, store, signal: lifetime.signal,
  notify: taskId => {
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('calendar:agent-work-changed', taskId);
    }
  }
});

function snapshot() {
  const saved = store.snapshot();
  return { ...saved, messenger, appVersion: app.getVersion(), shortcutAvailable: !!launcherPath && fs.existsSync(launcherPath), loginStart: loginStartState(), feedback: { available: feedback.feedbackAvailable(), info: feedbackInfo() }, google: googleCalendar.view(), update: { enabled: updatesEnabled, status: update.status, version: update.version ?? null, changes: update.changes ?? [], error: update.error ?? null, checkedAt: update.checkedAt ?? null }, whatsNew, rangeImport, demo: !!demo, factchatOffered: factchatOffered(), factchatGuideAvailable, agentGuideVideoAvailable, collector: { status: collector.status, managed: collector.managed, checkedAt: collectorCheckedAt, imported: lastImported, unverified: collector.unverified ?? 0, busyReason: collector.status === 'in-use' ? collector.busyReason ?? null : null, goeReason: ['ready', 'in-use'].includes(collector.status) ? null : collector.goeReason ?? null, brityReason: collector.status === 'in-use' ? null : collector.brityReason ?? null }, activity, collectorAvailable: !demo && !store.inboxOverride, chatRefreshFailed, chatCollection: selectedChatCollection(saved.chatRooms) };
}

function publish(periodic = false) {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send('calendar:changed', snapshot(), periodic === true);
  }
}

// 새 판 확인. 손으로 누르면 결과를 꼭 알리고, 저절로 확인할 때는 실패해도 조용히 넘어간다.
function checkUpdate(manual = false) {
  if (!updatesEnabled || updateRun || ['downloading', 'installing'].includes(update.status)) return Promise.resolve(snapshot());
  updateRun = (async () => {
    const previous = update;
    if (manual) { update = { ...update, status: 'checking', error: null }; publish(); }
    try {
      const result = await updater.checkForUpdate({ manifestUrl, mirrors: updateMirrors, goe: goeEdition, current: app.getVersion(), electron: process.versions.electron, signal: lifetime.signal });
      updateFailures = 0;
      // 같은 판을 이미 받아 두었으면(staged) 그대로 둔다.
      if (previous.status === 'staged' && result.status === 'available' && previous.version === result.version) update = { ...previous, checkedAt: Date.now() };
      else update = result.status === 'latest' ? { status: 'latest', version: app.getVersion(), checkedAt: Date.now() }
        : { status: result.status, version: result.version, changes: result.changes, checkedAt: Date.now(), manifest: result };
      if (update.status === 'available') void stageUpdate();
    } catch (error) {
      if (error?.status === 404) update = { status: 'unavailable', checkedAt: Date.now() };
      else {
        updateFailures += 1;
        if (manual || updateFailures >= 2) {
          // 이미 새 판을 알고 있으면 그 알림을 그대로 둔다(받기는 업데이트 버튼에서 다시 시도).
          update = ['available', 'full', 'staged'].includes(previous.status) ? previous
            : { status: 'unreachable', checkedAt: Date.now(), error: UPDATE_BLOCKED };
        } else {
          update = previous;
          clearTimeout(updateRetryTimer);
          updateRetryTimer = setTimeout(() => void checkUpdate(), UPDATE_RETRY);
          updateRetryTimer.unref?.();
        }
      }
    } finally {
      updateRun = null;
      publish();
    }
    return snapshot();
  })();
  return updateRun;
}




let stageRun = null;
function stageUpdate() {
  if (stageRun || !updatesEnabled || update.status !== 'available' || !update.manifest) return stageRun;
  const target = update;
  stageRun = (async () => {
    try {
      const staging = await updater.downloadPatch({ manifestUrl: target.manifest.source || manifestUrl, mirrors: [manifestUrl, ...updateMirrors], goe: goeEdition,
        update: target.manifest, stagingRoot: path.join(portableRoot, 'update-staging'), signal: lifetime.signal });
      await fs.promises.writeFile(path.join(portableRoot, 'update-staging', 'pending.txt'), staging, 'utf8');
      if (update.status === 'available' && update.version === target.version) { update = { ...update, status: 'staged', staging, error: null }; publish(); }
    } catch { /* 다음 확인이나 업데이트 단추에서 다시 받는다. */ } finally { stageRun = null; }
  })();
  return stageRun;
}

// 업데이트 버튼: 패치를 받아 지문을 맞추고 풀어 둔 뒤(받아 두었으면 그대로), 교체 스크립트를 띄우고 앱을 끈다.
async function applyUpdate() {
  if (!updatesEnabled || !['available', 'staged'].includes(update.status) || !update.manifest) throw new CalendarError('지금 받을 수 있는 새 판이 없습니다.');
  if (collectorRun || messengerNoteRun || draining) throw new CalendarError('쪽지를 가져오거나 정리하는 중입니다. 잠시 뒤 다시 눌러 주세요.');
  if (noteWork.pending().length) throw new CalendarError('AI가 맡은 일을 마친 뒤 업데이트해 주세요.');
  const manifest = update.manifest;
  if (stageRun) await stageRun;
  const staged = update.status === 'staged' && update.staging && fs.existsSync(path.join(update.staging, 'update-apply.ps1')) ? update.staging : null;
  update = { ...update, status: 'downloading', error: null };
  publish();
  let staging = staged;
  if (!staging) try {
    staging = await updater.downloadPatch({ manifestUrl: manifest.source || manifestUrl, mirrors: [manifestUrl, ...updateMirrors], goe: goeEdition, update: manifest, stagingRoot: path.join(portableRoot, 'update-staging'), signal: lifetime.signal });
  } catch {
    update = { ...update, status: 'available', error: UPDATE_BLOCKED.replace('새 판을 받을 서버에 연결하지 못했습니다.', '새 판을 받지 못했습니다.') };
    publish();
    throw new CalendarError(update.error);
  }
  update = { ...update, status: 'installing' };
  publish();
  // 교체가 중간에 끊겨도 다음에 실행기로 켤 때 마저 바꾸도록 적어 둔다(update-apply.ps1이 끝나면 지운다).
  await fs.promises.writeFile(path.join(portableRoot, 'update-staging', 'pending.txt'), staging, 'utf8');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `& (Join-Path $env:SCHOOL_CALENDAR_PATCH_STAGING 'update-apply.ps1') -Root $env:SCHOOL_CALENDAR_PATCH_ROOT -Staging $env:SCHOOL_CALENDAR_PATCH_STAGING -WaitPid ${process.pid}`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  // Windows PowerShell can exit before running the script when spawned directly as a detached process.
  const command = `""${powershell}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${encoded}"`;
  const child = spawn(path.join(system, 'cmd.exe'), ['/d', '/s', '/c', command],
    {
      detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
      env: { ...process.env, SCHOOL_CALENDAR_PATCH_ROOT: portableRoot, SCHOOL_CALENDAR_PATCH_STAGING: staging }
    });
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch {
    update = { ...update, status: 'available', error: '업데이트를 시작하지 못했습니다. 캘린더를 닫았다 다시 열어 주세요.' };
    publish();
    throw new CalendarError(update.error);
  }
  child.unref();
  setTimeout(() => app.quit(), 300);
  return snapshot();
}

// 판이 올라간 뒤 처음 켜면 무엇이 바뀌었는지 한 번 보여 준다. 새로 설치한 경우는 기록만 한다.
async function noteVersion() {
  if (demo) return;
  const current = app.getVersion();
  const seen = store.settings.seenVersion;
  if (seen === current) return;
  try {
    if (seen && updater.compareVersions(current, seen) > 0) whatsNew = { version: current, changes: updater.changesBetween(CHANGES, seen, current) };
  } catch {}
  await store.markVersionSeen(current);
}

function savedApiKey(connection) {
  const encrypted = store.settings[connection.keySetting];
  try {
    if (!encrypted || !safeStorage.isEncryptionAvailable()) throw new Error('Key unavailable');
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    throw new CalendarError(`설정에서 ${connection.name} 키를 다시 연결해 주세요.`);
  }
}

// 일반판과 소스 실행에서는 기존 팩트챗 연결만 유지한다.
const seoryongEdition = process.env.SCHOOL_CALENDAR_SEORYONG === '1';  // GOE판과 함께 쓸 수 있다(GOE 서룡판)
const agentGuidePage = 'AI-연결-안내-영상.html';
const agentGuideVideoAvailable = fs.existsSync(path.join(__dirname, agentGuidePage)) &&
  fs.existsSync(path.join(__dirname, '사용-설명서-파일', 'ai-work.mp4'));

const factchatGuideUrl = URL.canParse(process.env.SCHOOL_CALENDAR_FACTCHAT_GUIDE)
  ? new URL(process.env.SCHOOL_CALENDAR_FACTCHAT_GUIDE) : null;
const factchatGuideAvailable = seoryongEdition && factchatGuideUrl?.protocol === 'https:' &&
  factchatGuideUrl.hostname.endsWith('.factchat.bot');
function factchatOffered() {
  return seoryongEdition || store.aiProvider === 'factchat';
}

function runRefiner(note, options) {
  const provider = store.aiProvider;
  const connection = apiProviders.get(provider);
  return refineWithProvider(provider, note, {
    ...options,
    apiKey: connection ? savedApiKey(connection) : undefined, signal: lifetime.signal
  });
}

async function connectAi(provider, inputKey) {
  if (demo || testingAi) throw new CalendarError('AI 연결 시험을 사용할 수 없습니다.');
  const connection = apiProviders.get(provider);
  if (!connection && provider !== 'none' && provider !== 'codex' && provider !== 'claude') throw new CalendarError('AI 연결 방식을 선택해 주세요.');
  if (provider === 'factchat' && !factchatOffered()) throw new CalendarError('이 판에서는 팩트챗을 쓸 수 없습니다. 다른 연결 방식을 골라 주세요.');
  testingAi = true;
  try {
    if (provider === 'none') {
      await store.saveAiConnection(provider);
      publish();
      return snapshot();
    }
    let apiKey;
    if (connection) {
      apiKey = typeof inputKey === 'string' ? inputKey.trim() : '';
      if (!apiKey && store.aiProvider === provider) apiKey = savedApiKey(connection);
      if (!connection.keyPattern.test(apiKey)) throw new CalendarError(`${connection.name} 키를 붙여 넣어 주세요.`);
      if (!safeStorage.isEncryptionAvailable()) throw new CalendarError('이 Windows 계정에서 API 키를 보호해 저장할 수 없습니다.');
    }
    const sample = await refineWithProvider(provider, classifierSample, {
      rulesPath: path.join(__dirname, 'rules-seed.md'), codexExecutable: store.settings.codexExecutable, claudeExecutable: store.settings.claudeExecutable,
      apiKey, signal: lifetime.signal
    });
    let checked;
    try { checked = taskModel.fromResult(sample, classifierSample.title); } catch { checked = null; }
    if (checked?.type !== '할 일' || !checked.dates.some(entry => entry.date === '2030-05-10')) {
      throw new CalendarError('가짜 쪽지의 분류 결과가 예상과 다릅니다. 연결 시험을 다시 눌러 주세요.');
    }
    const encrypted = apiKey ? safeStorage.encryptString(apiKey).toString('base64') : undefined;
    await store.saveAiConnection(provider, encrypted);
    publish();
    return snapshot();
  } finally {
    testingAi = false;
    void autoRefine();
  }
}

async function autoRefine() {
  if (demo || draining || testingAi || closing || store.aiProvider === 'none') return;
  draining = true;
  try {
    let id;
    while (!closing && !testingAi && (id = store.nextAutomatic())) {
      await store.refine(id, runRefiner, { automatic: true, onStarted: publish });
      publish();
    }
  } catch {
    publish();
  } finally {
    draining = false;
  }
}

let refreshRun;
let refreshDay = new Date().toDateString();
function refresh(options, periodic = false) {
  // A slow tick may still be running when the next timer fires. Manual requests keep their own options.
  if (periodic && (refreshRun || closing)) return refreshRun;
  const run = (refreshRun || Promise.resolve()).catch(() => {}).then(async () => {
    const notesChanged = await store.refresh(periodic ? { periodic: true } : options);
    const batches = store.chatBatches;
    const tasks = store.tasks;
    const wasFailed = chatRefreshFailed;
    // 브리티의 저장된 대화는 새 쪽지가 없을 때도 확인한다. 샘플도 같은 경로를 쓴다.
    if (messenger.supportsChats) {
      try {
        await store.refreshChat();
        chatRefreshFailed = false;
      } catch {
        chatRefreshFailed = true;
      }
    }
    const day = new Date().toDateString();
    if (!periodic || notesChanged || tasks !== store.tasks || batches !== store.chatBatches ||
        wasFailed !== chatRefreshFailed || refreshDay !== day) {
      publish(periodic);
    }
    refreshDay = day;
    void autoRefine();
    if (!periodic) return snapshot();
  });
  refreshRun = run;
  const clear = () => { if (refreshRun === run) refreshRun = null; };
  run.then(clear, clear);
  return run;
}

// 쪽지 가져오기(2단계). 자동 갱신 주기·"쪽지 가져오기" 버튼·알림 클릭에서 부른다.
// manual: 버튼으로 가져옴(자동 분류가 꺼져 있어도 새 쪽지를 분류한다). force: 브리티를 쓰는 중이어도 가져온다(선생님이 확인함).
function pollCollector(connect = false, { manual = false, force = false, firstImport = false } = {}) {
  if (collectorRun) return collectorRun;
  if (chatRun) return chatRun.catch(() => {}).then(() => pollCollector(connect, { manual, force, firstImport }));
  if (!firstImport && store.settings.collectorFirstImportPending) return Promise.resolve(snapshot());
  if (closing || pausingCollector || messengerNoteRun || demo || store.inboxOverride || (!connect && !store.settings.collectorConnected)) return Promise.resolve(snapshot());
  const started = Date.now();
  collectorRun = (async () => {
    try {
      if (connect || !collector.managed || !['ready', 'in-use', 'list-unreadable'].includes(collector.status)) {
        if (connect || collector.status === 'idle') {
          collector = { status: 'connecting', managed: false };
          publish();
        }
        collector = await inspectCollector({ ...collectorOptions, signal: lifetime.signal });
        if (closing || pausingCollector) return snapshot();
        if (collector.status !== 'ready' || !collector.inboxDir) return firstImport ? snapshot() : await refresh();
        if (firstImport) {
          await store.saveCollectorConnection(collector.inboxDir, { firstImport: true });
          scheduleAutoRefresh();
          return snapshot();
        }
        if (!store.settings.collectorConnected || collector.inboxDir !== store.inboxDir) {
          await store.saveCollectorConnection(collector.inboxDir);
          await refresh();
        }
      }
      if (collector.managed && !closing && !pausingCollector) {
        // 머리줄에 "브리티에서 쪽지 확인 중"을 보인다. 돌려주는 snapshot에 남지 않게 수집이 끝나면 바로 지운다.
        activity = 'notes';
        publish();
        try { collector = await collectOnce({ ...collectorOptions, force, signal: lifetime.signal }); }
        finally { activity = null; }
        // 클래식 뷰 안내는 원 뷰로 읽힐 때까지 남긴다(재시작 뒤에도). 쪽지를 안 읽은 주기는 판단을 바꾸지 않는다.
        if (collector.brityView) await store.setBrityView(collector.brityView).catch(() => {});
        lastImported = collector.status === 'ready' || collector.status === 'list-unreadable' && collector.imported > 0
          ? collector.imported : null;
        if (collector.status === 'ready' && collector.inboxDir && collector.inboxDir !== store.inboxDir) {
          await store.saveCollectorConnection(collector.inboxDir);
        }
      }
      if (collector.status === 'in-use' && !manual) notifyInUse();
      if (collector.status !== 'in-use') inUseNotified = false;
      return closing ? snapshot() : await refresh(manual ? { classifyFrom: started } : undefined);
    } catch {
      collector = { status: 'unavailable', managed: false };
      return snapshot();
    } finally {
      collectorRun = null;
      collectorCheckedAt = Date.now();
      // Testing aid: set SCHOOL_CALENDAR_TRACE to a file path to record the result of every check.
      if (process.env.SCHOOL_CALENDAR_TRACE) fs.appendFile(process.env.SCHOOL_CALENDAR_TRACE, `${new Date().toTimeString().slice(0, 8)} calendar=${collector.status}\n`, () => {});
      publish();
      // Brity is running but unreadable (its window has not been shown since it started). Check again soon
      // so opening the window connects within seconds; after two minutes fall back to the regular interval.
      clearTimeout(retryTimer);
      if (!['unverified', 'list-unreadable'].includes(collector.status) || collector.goeReason === 'no-korean-ocr') unverifiedSince = 0;
      else if (!firstImport && !closing && !pausingCollector && store.settings.collectorConnected && store.autoRefreshValue('notes').enabled) {
        unverifiedSince ||= Date.now();
        if (Date.now() - unverifiedSince < 120_000) retryTimer = setTimeout(() => void pollCollector(), 5_000);
      }
    }
  })();
  return collectorRun;
}


function rangeDays(from, to) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !day.test(from)) || (to && !day.test(to)) || (!from && !to)) throw new CalendarError('시작일과 끝일을 골라 주세요.');
  if (from && to && from > to) throw new CalendarError('시작일이 끝일보다 늦습니다.');
  return { from: from || '', to: to || '' };
}

function rangeReady() {
  if (demo || store.inboxOverride) throw new CalendarError('샘플에서는 지난 쪽지를 불러올 수 없습니다.');
  if (!store.settings.collectorConnected || !collector.managed) throw new CalendarError(`머리줄에서 ${messenger.name}를 먼저 연결해 주세요.`);
  if (collectorRun || chatRun || messengerNoteRun || rangeImport?.running) throw new CalendarError(`${messenger.name}에서 처리 중입니다. 잠시 뒤 다시 눌러 주세요.`);
}

async function previewRange(from, to) {
  const days = rangeDays(from, to);
  rangeReady();
  const run = collectRange({ preview: true, ...collectorOptions, signal: lifetime.signal, ...days });
  collectorRun = run.then(() => snapshot());
  try {
    const result = await run;
    if (result.status === 'in-use' && goeEdition) throw new CalendarError('GOE 메신저를 쓰는 중입니다. 캘린더 창에서 다시 눌러 주세요.');
    if (result.status === 'list-unreadable') throw new CalendarError('GOE 메신저에 연결했지만 기간 안의 쪽지 목록을 확인하지 못했습니다.');
    if (result.status !== 'ready') throw new CalendarError(`${messenger.name} 쪽지 목록을 읽지 못했습니다. ${messenger.name} 창을 한 번 열어 둔 뒤 다시 눌러 주세요.`);
    return { visible: result.visible, matched: result.matched, fresh: result.fresh, unknown: result.unknown, oldest: result.oldest };
  } finally {
    collectorRun = null;
  }
}

async function importRange(from, to) {
  const days = rangeDays(from, to);
  rangeReady();
  rangeImport = { running: true, done: 0, total: 0, stopping: false };
  publish();
  let unreadableNotes = 0;
  const work = (async () => {
    let failed = false;
    // 한 번에 20건씩 연다. 확인하지 못한 쪽지가 남아 계속 돌지 않도록 횟수를 묶는다.
    for (let round = 0; round < 10 && !closing && !rangeImport.stopping; round++) {
      const result = await collectRange({ ...collectorOptions, signal: lifetime.signal, ...days });
      if (result.brityView) await store.setBrityView(result.brityView).catch(() => {});
      rangeImport.done += result.imported;
      rangeImport.total = Math.max(rangeImport.total, rangeImport.done + (result.remaining ?? 0));
      await store.refresh();
      publish();
      if (result.status !== 'ready') { failed = true; break; }
      if (!goeEdition && result.opened && !result.imported) {
        unreadableNotes = result.opened;
        break;
      }
      if (!result.remaining || !result.opened) break;
    }
    return failed;
  })();
  collectorRun = work.then(() => snapshot(), () => snapshot());
  try {
    const failed = await work;
    const summary = { imported: rangeImport.done, stopped: rangeImport.stopping, failed, unreadableNotes, pending: store.rangePending().length };
    return summary;
  } catch {
    return { imported: rangeImport.done, stopped: false, failed: true, pending: store.rangePending().length };
  } finally {
    collectorRun = null;
    rangeImport = null;
    await refresh().catch(() => {});
  }
}

// 자동 갱신 때 브리티를 쓰는 중이면 Windows 알림으로 묻는다. 누르면 지금 가져오고, 그냥 두면 다음 주기에 다시 본다.
function notifyInUse() {
  if (inUseNotified || !Notification.isSupported()) return;
  inUseNotified = true;
  const note = new Notification({
    title: messenger.appName, icon: path.join(__dirname, 'assets', 'app.png'),
    body: collector.busyReason === 'note-open'
      ? `${messenger.name}에 쪽지 창이 열려 있어 새 쪽지를 가져오지 않았습니다. 쪽지 창을 닫으면 다음 확인 때 가져옵니다.`
      : `${messenger.name}를 쓰는 중이라 새 쪽지를 가져오지 않았습니다. 이 알림을 누르면 지금 가져옵니다.`
  });
  note.on('click', () => {
    showWindow();
    void pollCollector(false, { manual: true, force: true });
  });
  showNotice(note);
}

function chatOptions() {
  return { ...collectorOptions, chatDirectory: path.join(dataDir, 'chats'), signal: lifetime.signal };
}

function chatBusy() {
  return chatRun || collectorRun || closing || pausingCollector || messengerNoteRun;
}

function runChatOperation(action) {
  chatRun = Promise.resolve().then(action).finally(() => { chatRun = null; });
  return chatRun;
}



const CHAT_GUIDE = {
  'not-running': '브리티 메신저가 꺼져 있습니다. 브리티를 켜고 로그인한 뒤 다시 눌러 주세요.',
  tray: '브리티 창이 닫혀 트레이에만 있습니다. 화면 오른쪽 아래 트레이의 브리티 아이콘을 눌러 창을 연 뒤 다시 눌러 주세요.',
  'menu-open': '브리티 화면에 메뉴가 열려 있습니다. 브리티 창을 눌러 Esc를 누른 뒤 다시 눌러 주세요.',
  'not-minimized': '브리티 창이 열려 있어 자동으로는 가져오지 않았습니다. 지금 가져오기를 누르면 바로 가져옵니다(창을 최소화하거나 닫아 두면 자동으로 가져옵니다).',
  'in-use': '가져오는 중에 브리티를 쓰셔서 멈췄습니다. 다 쓰신 뒤 다시 눌러 주세요.',
  conflict: '브리티에서 다른 일을 처리하는 중입니다. 잠시 뒤 다시 눌러 주세요.'
};
const CHAT_UNKNOWN = '브리티 대화방 화면을 읽지 못했습니다. 이렇게 해 보세요: ① 브리티 창을 눌러 Esc ② 브리티에 로그인돼 있는지 확인 ③ 캘린더를 껐다 켜기 ④ 브리티를 껐다 켜기. 그래도 안 되면 알려 주세요.';

function chatGuide(result) {
  if (result.status === 'ready') return '';
  const status = result.status === 'waiting' ? 'in-use' : result.status === 'busy' ? 'conflict' : result.status;
  if (result.reason && CHAT_GUIDE[result.reason]) return CHAT_GUIDE[result.reason];
  if (status === 'offline') return CHAT_GUIDE['not-running'];
  return CHAT_GUIDE[status] || CHAT_UNKNOWN;
}

function checkChatResult(result) {
  if (result.status === 'ready') return result;
  throw new CalendarError(chatGuide(result));
}

function chatCollectionSummary(result, roomKeys, checkedAt) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const status = result.status === 'waiting' ? 'in-use' : result.status === 'busy' ? 'conflict' : result.status;
  const holds = (Array.isArray(result.holds) ? result.holds : result.holds ? [result.holds] : [])
    .filter(item => typeof item?.key === 'string' && typeof item.reason === 'string').map(({ key, reason }) => ({ key, reason }));
  return {
    roomKeys, checkedAt, status, added: count(result.added), read: count(result.read),
    retry: count(result.retry), needsReview: count(result.needsReview), baselines: count(result.baselines),
    gaps: count(result.gaps), holds, candidates: count(result.candidates),
    reason: typeof result.reason === 'string' ? result.reason : '', guide: chatGuide(result)
  };
}

function selectedChatCollection(rooms) {
  if (!lastChatCollection) return null;
  const { roomKeys, ...summary } = lastChatCollection;
  if (rooms.length !== roomKeys.length || rooms.some(room => !roomKeys.includes(room.key))) return null;
  return summary;
}

async function loadLastChatCollection() {
  lastChatCollection = null;
  if (!messenger.supportsChats || demo || store.inboxOverride) return;
  try {
    const record = JSON.parse(await fs.promises.readFile(path.join(dataDir, 'chats', 'status.json'), 'utf8'));
    const checkedAt = Date.parse(record.checkedAt);
    if (Number.isFinite(checkedAt) && Array.isArray(record.roomKeys)) {
      lastChatCollection = chatCollectionSummary(record, record.roomKeys, checkedAt);
    }
  } catch {
    // 아직 기록이 없거나 이전 판에서 만든 상태 파일이다.
  }
}

async function loadChatRooms() {
  if (!messenger.supportsChats) throw new CalendarError('이 판에서는 대화방을 가져올 수 없습니다.');
  if (demo) return { roomChoices: demo.listChatRooms(), needsReview: 0 };
  if (store.inboxOverride) throw new CalendarError('이 실행 환경에서는 브리티 대화방을 읽을 수 없습니다.');
  if (chatBusy()) throw new CalendarError('브리티에서 처리 중입니다. 잠시 뒤 다시 눌러 주세요.');
  return runChatOperation(async () => checkChatResult(await listChatRooms({ ...chatOptions(), manual: true })));
}

// 대화방 자동 갱신은 저장한 방만 읽는다.
async function pollChats() {
  if (collectorRun) await collectorRun.catch(() => {});
  if (demo || store.inboxOverride || chatBusy()) return;
  if (store.settings.collectorFirstImportPending || !store.autoRefreshValue('chats').enabled) return;
  const roomKeys = store.chatRooms().map(room => room.key);
  if (!roomKeys.length) return;
  return runChatOperation(() => collectChatRooms(roomKeys));
}

// 고른 방을 읽고, 새 글을 바로 묶어 후보를 찾는다(기다리지 않음). 머리줄은 읽는 중 → 후보 찾는 중으로 바뀐다.
async function collectChatRooms(roomKeys, { manual = false } = {}) {
  const live = () => new Set(store.tasks.filter(task => task.candidate && !task.candidate.discarded).map(task => task.id));
  const before = live();
  const result = await readChats(roomKeys, manual);
  if (!closing) {
    activity = 'chat-deciding';
    publish();
    try { await refresh(); } finally { activity = null; }
  }
  const candidates = [...live()].filter(id => !before.has(id)).length;
  lastChatCollection = chatCollectionSummary({ ...result, candidates }, roomKeys, Date.now());
  publish();
  return snapshot();
}

// 대화방을 읽는 동안 머리줄에 "브리티에서 대화방 읽는 중"을 보인다.
async function readChats(roomKeys, manual = false) {
  activity = 'chats';
  publish();
  try { return await collectChats({ ...chatOptions(), roomKeys, manual }); }
  finally { activity = null; }
}

// 설정의 대화방 "지금 가져오기". 자동이 꺼져 있어도 저장한 방을 한 번 읽는다.
// 브리티가 최소화돼 있지 않은 것 같은 사정은 오류로 던지지 않고 마지막 확인 기록에 남겨 화면이 보여 준다.
async function collectChatsNow() {
  if (!messenger.supportsChats) throw new CalendarError('이 판에서는 대화방을 가져올 수 없습니다.');
  if (demo || store.inboxOverride) throw new CalendarError('샘플에서는 대화방을 가져올 수 없습니다.');
  const roomKeys = store.chatRooms().map(room => room.key);
  if (!roomKeys.length) throw new CalendarError('가져올 대화방을 먼저 골라 저장해 주세요.');
  if (chatBusy()) throw new CalendarError('브리티에서 처리 중입니다. 잠시 뒤 다시 눌러 주세요.');
  // 선생님이 직접 누름: 브리티 창이 열려 있어도 잠깐 최소화해 읽고 되돌린다.
  return runChatOperation(() => collectChatRooms(roomKeys, { manual: true }));
}

// 설정의 자동 갱신 주기로 타이머를 다시 건다.
function scheduleAutoRefresh() {
  clearInterval(noteTimer);
  noteTimer = null;
  const notes = store.autoRefreshValue('notes');
  if (!notes.enabled || store.settings.collectorFirstImportPending) {
    clearTimeout(retryTimer);
    unverifiedSince = 0;
  }
  if (!demo && !store.settings.collectorFirstImportPending && notes.enabled) {
    noteTimer = setInterval(() => void pollCollector(), notes.minutes * 60_000);
  }
  scheduleChatRefresh();
}

function scheduleChatRefresh() {
  clearInterval(chatTimer);
  chatTimer = null;
  if (!messenger.supportsChats || demo || store.inboxOverride || store.settings.collectorFirstImportPending) return;
  const chats = store.autoRefreshValue('chats');
  if (chats.enabled && store.chatRooms().length) {
    chatTimer = setInterval(() => void pollChats().catch(() => {}), chats.minutes * 60_000);
  }
}

// 앱을 짧은 경로(C:\Users\WINDOW~1\…)로 켜면 창 주소와 view 경로의 글자가 달라진다. 실제 파일 경로로 견준다.
let viewRealPath = null;
function isCalendarPage(url) {
  if (url === pathToFileURL(view).href) return true;
  if (typeof url !== 'string' || !url.startsWith('file:')) return false;
  try {
    viewRealPath ??= fs.realpathSync.native(view).toLowerCase();
    return fs.realpathSync.native(fileURLToPath(url)).toLowerCase() === viewRealPath;
  } catch {
    return false;
  }
}

function bind(action, handler) {
  ipcMain.handle(`calendar:${action}`, async (event, ...args) => {
    const frame = event.senderFrame;
    if (!window || event.sender !== window.webContents || !frame || frame !== event.sender.mainFrame || !isCalendarPage(frame.url)) {
      return { ok: false, error: '캘린더 창에서만 사용할 수 있습니다.' };
    }
    try {
      await ready;
      return { ok: true, value: await handler(...args) };
    } catch (error) {
      return { ok: false, error: error instanceof CalendarError ? error.message : '작업을 완료하지 못했습니다. 잠시 뒤 다시 시도해 주세요.' };
    }
  });
}

function changed(task) {
  publish();
  return task;
}

// 학교(나이스): 학사일정은 학교를 고를 때·켤 때(일주일 지났거나 학년도가 바뀌면)·다시 받기를 누를 때 받는다. 급식은 그날 것만 1시간 기억한다.
function neisOptions() {
  const key = process.env.SCHOOL_CALENDAR_NEIS_KEY || store.settings?.neisKey;
  return typeof key === 'string' && /^[A-Za-z0-9]{10,64}$/.test(key) ? { key } : {};
}
async function neisCall(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof neis.NeisError) throw new CalendarError(error.message);
    throw error;
  }
}
let schoolRun = null;
function refreshSchoolSchedule() {
  schoolRun ??= (async () => {
    const school = store.settings?.school;
    if (!school) return;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const range = neis.schoolYearRange(today);
    try {
      const events = await neis.fetchSchedule(school, range.from, range.to, neisOptions());
      await store.saveSchoolSchedule(school, events, range);
    } catch (error) {
      store.setSchoolError(error instanceof neis.NeisError ? error.message : '학사일정을 받지 못했습니다.');
    }
    publish();
  })().finally(() => { schoolRun = null; });
  return schoolRun;
}
// 마감 알림: 하루 한 번 Windows 알림. 누르면 앱 창을 앞으로. 알릴 것이 없는 날은 띄우지 않는다.
function alertLines({ dueToday, dueTomorrow, eventsToday }) {
  const names = list => list.slice(0, 3).map(item => `${item.time ? `${item.time} ` : ''}${item.label}`).join(', ') + (list.length > 3 ? ` 외 ${list.length - 3}` : '');
  return [
    dueToday.length && `오늘 마감 ${dueToday.length}: ${names(dueToday)}`,
    eventsToday.length && `오늘 일정 ${eventsToday.length}: ${names(eventsToday)}`,
    dueTomorrow.length && `내일 마감 ${dueTomorrow.length}: ${names(dueTomorrow)}`
  ].filter(Boolean);
}
function showDeadlineAlert(digest, test = false) {
  const lines = alertLines(digest);
  if (!Notification.isSupported()) throw new CalendarError('이 PC에서는 Windows 알림을 쓸 수 없습니다.');
  if (!lines.length && !test) return false;
  const note = new Notification({
    title: `${messenger.appName} · 오늘 할 일`, icon: path.join(__dirname, 'assets', 'app.png'),
    body: lines.length ? lines.join('\n') : '오늘·내일 마감과 오늘 일정이 없습니다. (시험 알림)'
  });
  note.on('click', showWindow);
  showNotice(note);
  return true;
}
async function checkDeadlineAlert() {
  const digest = store.alertDue();
  if (!digest) return;
  await store.markAlerted(digest.day);
  showDeadlineAlert(digest);
}

const meals = new Map();
async function todayMeal(date) {
  const school = store.settings?.school;
  if (!school || !taskModel.validDate(date)) return null;
  const cacheKey = `${school.office}-${school.code}-${date}`;
  const cached = meals.get(cacheKey);
  if (cached && Date.now() - cached.at < 3_600_000) return cached.value;
  const value = { date, meals: await neisCall(() => neis.fetchMeals(school, date, neisOptions())) };
  meals.set(cacheKey, { at: Date.now(), value });
  return value;
}

async function retryNoteAttachments(id) {
  if (!goeEdition || demo || closing || pausingCollector || store.inboxOverride) {
    throw new CalendarError('현재는 GOE 첨부를 다시 받을 수 없습니다.');
  }
  if (collectorRun || chatRun || messengerNoteRun || ['downloading', 'installing'].includes(update.status)) {
    throw new CalendarError('GOE 메신저 또는 캘린더에서 처리 중입니다. 잠시 뒤 다시 눌러 주세요.');
  }
  const note = store.notes.get(store.getTask(id).noteId);
  if (store.inbox.status !== 'ready' || !note?.goeAttachments || note.verified !== true) {
    throw new CalendarError('캘린더에서 원문이 확인된 GOE 쪽지의 첨부를 다시 받을 수 있습니다.');
  }
  if (!store.settings.collectorConnected) throw new CalendarError('GOE 메신저를 먼저 연결해 주세요.');
  const work = (async () => {
    const [active, managed] = await Promise.all([
      fs.promises.realpath(store.inboxDir),
      fs.promises.realpath(defaultInbox)
    ]).catch(() => []);
    if (!active || !managed || active.toLowerCase() !== managed.toLowerCase()) {
      throw new CalendarError('현재 캘린더의 GOE 수집 폴더를 확인하지 못했습니다.');
    }
    const result = await retryGoeAttachments(note.id, { ...collectorOptions, signal: lifetime.signal });
    if (result.status === 'in-use' && result.busyReason === 'note-open') {
      throw new CalendarError('GOE 메신저에 쪽지 창이 열려 있어 받지 않았습니다. 쪽지 창을 닫은 뒤 다시 눌러 주세요.');
    }
    if (result.status === 'in-use' || result.status === 'conflict') {
      throw new CalendarError('GOE 메신저를 처리 중입니다. 잠시 뒤 캘린더에서 다시 눌러 주세요.');
    }
    if (result.status === 'offline') throw new CalendarError('GOE 메신저를 열고 로그인한 뒤 다시 눌러 주세요.');
    if (result.status === 'list-unreadable') throw new CalendarError('GOE 메신저에 연결했지만 첨부를 찾을 쪽지 목록을 확인하지 못했습니다.');
    if (result.status !== 'ready') throw new CalendarError('GOE 쪽지 목록을 확인하지 못했습니다. GOE 창을 한 번 연 뒤 다시 시도해 주세요.');
    await store.refresh();
    return { attachStatus: result.attachStatus, attached: result.attached };
  })();
  collectorRun = work.then(() => snapshot(), () => snapshot());
  activity = 'attachments';
  publish();
  try {
    return await work;
  } finally {
    collectorRun = null;
    activity = null;
    publish();
  }
}

async function showOriginalInGoe(note) {
  if (!GOE_NOTE_ID.test(note.id ?? '')) throw new CalendarError('GOE 메신저에서 가져온 쪽지만 원문을 열 수 있습니다.');
  messengerNoteRun = openGoeOriginal(note.id, collectorOptions);
  try {
    const result = await messengerNoteRun;
    if (result.status === 'ready') {
      if (result.original === 'opened' || result.original === 'opened-background') return { foreground: result.original === 'opened' };
    }
    const messages = {
      'in-use': 'GOE 메신저에 열린 쪽지 창이 있거나 쓰는 중이라 열지 않았습니다. 쪽지 창을 닫은 뒤 다시 눌러 주세요.',
      offline: 'GOE 메신저에 로그인한 뒤 다시 눌러 주세요.',
      'list-unreadable': 'GOE 메신저에 연결했지만 쪽지 목록을 확인하지 못했습니다.',
      conflict: 'GOE 메신저에서 쪽지를 가져오는 중입니다. 잠시 뒤 다시 눌러 주세요.',
      unverified: 'GOE 메신저 쪽지함 화면을 읽지 못했습니다. GOE 메신저 창에 열린 메뉴나 설정 창이 있으면 닫고 다시 눌러 주세요.'
    };
    throw new CalendarError(messages[result.status] || 'GOE 메신저 쪽지함에서 이 쪽지를 찾지 못했습니다. 아래 보낸 사람과 받은 시각으로 찾아 주세요.');
  } finally {
    messengerNoteRun = null;
  }
}

async function openMessengerNote(id) {
  const target = goeEdition ? '쪽지 원문' : '답장창';
  if (demo || closing) throw new CalendarError(`현재는 ${messenger.name} ${target}을 열 수 없습니다.`);
  const task = store.getTask(id);
  const note = store.notes.get(task.noteId);
  if (note?.verified !== true || store.inbox.status !== 'ready') {
    throw new CalendarError(`캘린더에서 원문이 확인된 쪽지의 ${target}을 열 수 있습니다.`);
  }
  if (collectorRun || chatRun || rangeImport?.running || messengerNoteRun) throw new CalendarError(`${messenger.name}에서 처리 중입니다. 잠시 뒤 다시 눌러 주세요.`);
  activity = 'open-note';
  publish();
  try {
    return goeEdition ? await showOriginalInGoe(note) : await replyInBrityNote(note);
  } finally {
    activity = null;
    publish();
  }
}

async function replyInBrityNote(note) {
  messengerNoteRun = openBrityReply(note, collectorOptions);
  try {
    const result = await messengerNoteRun;
    if (result === 'opened' || result === 'opened-background') return { foreground: result === 'opened' };
    // 답장창은 못 열었어도 브리티에 그 쪽지는 띄워 둔 경우: 실패가 아니라 안내로 돌려준다.
    const shown = {
      'reply-unavailable': '브리티에 쪽지를 띄웠습니다. 답장 버튼을 찾지 못해 답장창은 열지 않았습니다. 브리티에서 답장을 눌러 주세요.',
      'reply-in-use': '브리티에 쪽지를 띄웠습니다. 작성 중인 쪽지 창이 있어 답장창은 열지 않았습니다.',
      'reply-unconfirmed': '브리티에 쪽지를 띄웠습니다. 답장창이 열렸는지는 확인하지 못했습니다. 작업 표시줄에서 브리티 창을 확인해 주세요.'
    };
    if (shown[result]) return { foreground: false, notice: shown[result] };
    const messages = {
      busy: '브리티 수집기가 사용 중입니다. 아래 보낸 사람과 받은 시각으로 브리티에서 쪽지를 찾을 수 있습니다.',
      offline: '브리티 메신저에 로그인한 뒤 다시 눌러 주세요.',
      'not-found': '현재 쪽지 목록에서 찾지 못했습니다. 아래 보낸 사람과 받은 시각으로 찾아 주세요.',
      unverified: '브리티에 표시된 쪽지를 확인하지 못했습니다. 아래 보낸 사람과 받은 시각으로 찾아 주세요.'
    };
    throw new CalendarError(messages[result] || '브리티 답장창을 열 수 없습니다. 아래 보낸 사람과 받은 시각으로 찾아 주세요.');
  } finally {
    messengerNoteRun = null;
  }
}

function bindHandlers() {
  bind('load', snapshot);
  bind('refresh', refresh);
  bind('detail', async id => {
    const detail = await store.detail(id);
    const note = detail.note;
    return { ...detail, noteActions: note && note.verified !== false ? noteActions(note) : null };
  });
  bind('search', query => store.search(query));
  bind('message-seen', async (kind, id) => changed(await store.markMessageSeen(kind, id)));
  bind('chat-batch', id => store.chatBatch(id));
  bind('forwarded-accept', async (batchId, messageIndex, lineIndex, input) => changed(await store.acceptForwardedLine(batchId, messageIndex, lineIndex, input)));
  bind('forwarded-review', async id => changed(await store.reviewForwardedBatch(id)));
  bind('chat-batch-finish', async (id, candidateIds) => {
    await store.finishChatBatch(id, candidateIds);
    return changed(snapshot());
  });
  bind('open-messenger-note', openMessengerNote);
  bind('manual-reply-ready', () => manualReply?.ready() ?? false);
  if (manualReply) bind('pick-reply-files', manualReply.pick);
  if (manualReply) bind('send-manual-reply', manualReply.send);
  bind('goe-attachment-retry', retryNoteAttachments);
  bind('create', async input => changed(await store.create(input)));
  bind('memo-polish', async draft => {
    if (demo) throw new CalendarError('메모 다듬기는 AI를 연결한 일반 실행에서 쓸 수 있습니다.');
    const provider = store.aiProvider;
    if (provider === 'none') throw new CalendarError('설정에서 AI를 먼저 연결해 주세요.');
    const connection = apiProviders.get(provider);
    return require('./memo').polishMemo(provider, draft, {
      apiKey: connection ? savedApiKey(connection) : undefined,
      codexExecutable: store.settings.codexExecutable,
      claudeExecutable: store.settings.claudeExecutable,
      signal: lifetime.signal
    });
  });
  bind('memo-register', async input => changed(await store.registerMemo(input)));
  bind('update', async (id, input) => changed(await store.update(id, input)));
  bind('reference-seen', async (id, seen, revision) => changed(await store.markReferenceSeen(id, seen, revision)));
  bind('candidate-accept', async (id, input) => changed(await store.acceptCandidate(id, input)));
  bind('candidate-apply', async (id, targetId) => changed(await store.applyCandidateChange(id, targetId)));
  bind('candidate-discard', async input => changed(await store.discardCandidates({ id: input?.id, batchId: input?.batchId })));
  bind('candidate-restore', async id => changed(await store.restoreCandidate(id)));
  bind('done', async (id, done, index, revision) => changed(await store.setDone(id, done, index, revision)));
  bind('pinned', async (id, pinned) => changed(await store.setPinned(id, pinned)));
  bind('important', async (id, important) => changed(await store.setImportant(id, important)));
  bind('replied', async (id, replied) => changed(await store.setReplied(id, replied)));
  bind('profile', async input => changed(await store.setProfile(input)));
  bind('school-search', name => neisCall(() => neis.searchSchools(name, neisOptions())));
  bind('school-set', async school => {
    const value = school ? await neisCall(() => neis.schoolValue(school)) : null;
    const next = changed(await store.setSchool(value));
    if (value) void refreshSchoolSchedule();
    return next;
  });
  bind('school-refresh', async () => {
    await refreshSchoolSchedule();
    return snapshot();
  });
  bind('meal', date => todayMeal(date));
  bind('remove', async id => {
    await store.remove(id);
    return changed(snapshot());
  });
  bind('deadline-alerts', async enabled => changed(await store.setDeadlineAlerts(enabled)));
  bind('show-meal', async enabled => changed(await store.setShowMeal(enabled)));
  bind('repeat', async (id, every) => changed(await store.setRepeat(id, every)));
  bind('repeat-skip', async id => {
    await store.skipOccurrence(id);
    return changed(snapshot());
  });
  bind('repeat-stop', async id => {
    const result = await store.stopSeries(id);
    return { ...changed(snapshot()), repeatRemoved: result.removed };
  });
  bind('deadline-alert-test', () => {
    const day = offset => { const date = new Date(); date.setDate(date.getDate() + offset); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };
    return showDeadlineAlert(store.deadlineDigest(day(0), day(1)), true);
  });
  bind('refine', async id => {
    if (demo) throw new CalendarError('샘플에 준비된 정리 내용을 볼 수 있습니다.');
    if (store.aiProvider === 'none') throw new CalendarError('설정에서 AI를 먼저 연결해 주세요.');
    return changed(await store.refine(id, runRefiner, { onStarted: publish }));
  });
  bind('refine-preview', async id => {
    // 다듬기 전에 보낼 내용을 보여 준다.
    const inbox = store.notes;
    const { note } = await store.detail(id);
    if (!note) throw new CalendarError('다듬을 원문을 불러올 수 없습니다.');
    const connection = apiProviders.get(store.aiProvider);
    const input = buildNoteInput(classificationSource(withMaskingContext(note, inbox)),store.settings.profile);
    const route = (sender, recipients) => [sender, recipients.join(', ')].filter(Boolean).join(' → ');
    const body = [route(input.senderRole, input.recipientRoles ?? [input.recipientRole]),
      input.latestBody, ...input.quotedNotes.map(quote => [
      [quote.title, quote.datetime, route(quote.senderRole, quote.recipientRoles ?? [])].filter(Boolean).join(' · '),
      quote.body,
    ].filter(Boolean).join('\n'))].filter(Boolean).join('\n\n');
    return {
      provider: connection?.name ?? (store.aiProvider === 'claude' ? 'Claude Code CLI' : 'Codex CLI(OpenAI)'),
      title: input.title, body, attachmentNames: []
    };
  });
  bind('ai-connect', connectAi);
  bind('claude-status', async () => {
    const executable = claudeCli.findClaude(store.settings.claudeExecutable);
    return { executable, loggedIn: executable ? await claudeCli.loginStatus(executable) : false };
  });
  // 설치는 반드시 묻고 한다. 무엇을 어디서 받아 어디에 까는지 보여 준다.
  bind('claude-install', async () => {
    if (demo) throw new CalendarError('샘플에서는 쓸 수 없습니다.');
    const existing = claudeCli.findClaude(store.settings.claudeExecutable);
    if (existing) return { executable: existing, installed: false };
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', buttons: ['설치', '취소'], defaultId: 0, cancelId: 1, noLink: true,
      title: 'Claude Code 설치', message: '이 PC에 Claude Code가 없습니다. 지금 설치할까요?',
      detail: `Anthropic 공식 설치 명령으로 Claude Code를 내려받아 이 Windows 사용자 폴더(${path.join(os.homedir(), '.local', 'bin')})에 설치합니다. 관리자 권한은 필요 없고 1~2분 걸립니다.\n\n실행할 명령: ${claudeCli.INSTALL_COMMAND}\n\n설치가 끝나면 로그인 창이 열립니다.`
    });
    if (response !== 0) return { executable: null, installed: false, cancelled: true };
    const { executable } = await claudeCli.installClaude({ signal: lifetime.signal });
    return { executable, installed: true };
  });
  bind('claude-login', async () => {
    if (demo) throw new CalendarError('샘플에서는 쓸 수 없습니다.');
    const result = await claudeCli.openClaudeLogin(store.settings.claudeExecutable);
    return { ...result, loggedIn: await claudeCli.loginStatus(result.executable) };
  });
  bind('claude-install-copy', () => {
    clipboard.writeText(claudeCli.INSTALL_COMMAND);
    return claudeCli.INSTALL_COMMAND;
  });
  // Codex(ChatGPT 구독): 없으면 묻고 공식 명령으로 설치하고, 로그인이 안 됐으면 로그인 창을 연다.
  bind('codex-status', () => codexCli.codexStatus(store.settings.codexExecutable));
  bind('codex-install', async () => {
    if (demo) throw new CalendarError('샘플에서는 쓸 수 없습니다.');
    const { executable: existing } = await codexCli.codexStatus(store.settings.codexExecutable);
    if (existing) return { executable: existing, installed: false };
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', buttons: ['설치', '취소'], defaultId: 0, cancelId: 1, noLink: true,
      title: 'Codex 설치', message: '이 PC에 캘린더가 쓸 수 있는 Codex가 없습니다. 지금 설치할까요?',
      detail: `OpenAI 공식 설치 명령으로 Codex를 내려받아 이 Windows 사용자 폴더(${path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex')})에 설치합니다. 관리자 권한은 필요 없고 1~2분 걸립니다.\n\n실행할 명령: ${codexCli.INSTALL_COMMAND}\n\n설치가 끝나면 ChatGPT 로그인 창이 열립니다.`
    });
    if (response !== 0) return { executable: null, installed: false, cancelled: true };
    const { executable } = await codexCli.installCodex({ signal: lifetime.signal });
    return { executable, installed: true };
  });
  bind('codex-login', async () => {
    if (demo) throw new CalendarError('샘플에서는 쓸 수 없습니다.');
    const { executable } = await codexCli.codexStatus(store.settings.codexExecutable);
    if (!executable) throw new CalendarError('이 PC에서 쓸 수 있는 Codex를 찾지 못했습니다. ‘연결 확인 후 저장’을 누르면 설치할지 묻습니다.');
    const { closed } = await codexCli.openCodexLogin(executable);
    return { closed, loggedIn: await codexCli.loginStatus(executable) };
  });
  bind('codex-install-copy', () => {
    const command = `powershell -ExecutionPolicy ByPass -c "${codexCli.INSTALL_COMMAND}"`;
    clipboard.writeText(command);
    return command;
  });
  bind('open-ai-guide', async page => {
    const urls = {
      key: 'https://platform.openai.com/api-keys',
      billing: 'https://platform.openai.com/settings/organization/billing/overview',
      'codex-desktop': 'https://developers.openai.com/codex/app/windows',
      'claude-setup': 'https://code.claude.com/docs/en/setup',
      'anthropic-key': 'https://platform.claude.com/settings/keys',
      'antigravity-setup': 'https://antigravity.google/docs/getting-started/?tab=cli'
    };
    if (page === 'anthropic-guide') {
      const failure = await shell.openPath(path.join(__dirname, 'Claude-API-연결-안내.html'));
      if (failure) throw new CalendarError('안내서를 열지 못했습니다. 앱 폴더의 Claude-API-연결-안내.html을 직접 열어 주세요.');
      return;
    }
    if (page === 'agent-video' && !agentGuideVideoAvailable) throw new CalendarError('앱 폴더에서 안내 영상 파일을 찾을 수 없습니다.');
    if (page === 'factchat' && factchatGuideAvailable) {
      await shell.openExternal(factchatGuideUrl.href);
      return;
    }
    // CLI 방식은 앱 폴더의 한국어 안내서를 연다(설치·로그인이 막혔을 때 따라 하는 순서).
    const localGuides = { claude: 'Claude-연결-안내.html', codex: 'Codex-연결-안내.html', 'openai-guide': 'API-연결-안내.html', start: '처음-시작-안내.html', manual: '사용-설명서.html', 'agent-video': agentGuidePage };
    if (Object.hasOwn(localGuides, page)) {
      const failure = await shell.openPath(path.join(__dirname, localGuides[page]));
      if (failure) throw new CalendarError(`안내서를 열지 못했습니다. 앱 폴더의 ${localGuides[page]}을 직접 열어 주세요.`);
      return;
    }
    if (!Object.hasOwn(urls, page)) throw new CalendarError('열 수 없는 안내입니다.');
    await shell.openExternal(urls[page]);
  });
  bind('collector-connect', () => pollCollector(true, { firstImport: true }));
  bind('collector-first-import-finish', async automatic => {
    await store.finishCollectorFirstImport(automatic);
    scheduleAutoRefresh();
    publish();
    return snapshot();
  });
  // 쪽지 가져오기 버튼. force는 "브리티를 쓰는 중입니다. 지금 가져올까요?"에 예라고 답한 경우.
  bind('collect-now', force => pollCollector(!store.settings.collectorConnected, { manual: true, force: force === true }));
  bind('range-preview', previewRange);
  bind('range-import', importRange);
  bind('range-stop', () => { if (rangeImport) rangeImport.stopping = true; publish(); return snapshot(); });
  bind('range-classify', async () => {
    const count = await store.queueRangeClassify();
    publish();
    void autoRefine();
    return count;
  });
  bind('backlog-classify', async () => {
    const count = await store.queueBacklogClassify();
    publish();
    void autoRefine();
    return count;
  });
  bind('auto-refresh', async input => {
    await store.setAutoRefresh(input);
    scheduleAutoRefresh();
    publish();
    return snapshot();
  });
  bind('chats-collect-now', collectChatsNow);
  bind('chat-rooms-list', loadChatRooms);
  bind('chat-rooms-save', rooms => {
    if (!messenger.supportsChats) throw new CalendarError('이 판에서는 대화방을 가져올 수 없습니다.');
    if (chatBusy()) throw new CalendarError('브리티에서 처리 중입니다. 잠시 뒤 다시 저장해 주세요.');
    return runChatOperation(async () => {
      await store.setChatRooms(rooms);
      scheduleChatRefresh();
      publish();
      return snapshot();
    });
  });
  bind('automatic', async enabled => {
    if (demo) throw new CalendarError('샘플은 준비된 데이터로 표시합니다.');
    if (enabled && store.aiProvider === 'none') throw new CalendarError('AI 연결 시험을 먼저 완료해 주세요.');
    await store.setAutomatic(enabled);
    publish();
    if (enabled) void autoRefine();
    return snapshot();
  });
  // 첨부 저장 폴더: 폴더 고르기 창에서 고르거나 기본(Windows 다운로드)으로 되돌린다.
  bind('downloads-choose', async () => {
    if (!store.downloadsDir) throw new CalendarError('샘플에서는 첨부를 따로 저장하지 않습니다.');
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '첨부 저장 폴더 고르기', defaultPath: store.snapshot().downloads.folder, properties: ['openDirectory', 'createDirectory']
    });
    if (canceled || !filePaths?.[0]) return snapshot();
    await store.setDownloadsDir(filePaths[0]);
    publish();
    return snapshot();
  });
  bind('downloads-reset', async () => {
    await store.setDownloadsDir(null);
    publish();
    return snapshot();
  });
  bind('downloads-open', async () => {
    const { folder } = store.snapshot().downloads;
    if (!folder || await shell.openPath(folder)) throw new CalendarError('저장 폴더를 열 수 없습니다.');
  });
  // 7단계: 백업 만들기·되돌리기, 정리 기준 새 판 고르기.
  bind('reconnect-folder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '옮긴 수업 자료나 쪽지 첨부가 있는 폴더 고르기', properties: ['openDirectory']
    });
    if (canceled || !filePaths?.[0]) return { canceled: true };
    const result = await store.reconnectFolder(filePaths[0]);
    return { ...result, snapshot: snapshot() };
  });
  bind('backup-sizes', () => store.backupFileSizes());
  bind('backup-create', async options => {
    const { buffer, manifest } = await store.createBackup(options);
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: '백업 저장', defaultPath: path.join(app.getPath('documents'), `${path.parse(launcherName).name.replaceAll(' ', '')}-backup-${new Date().toISOString().slice(0, 10)}.zip`),
      filters: [{ name: '백업 ZIP', extensions: ['zip'] }]
    });
    if (canceled || !filePath) return { saved: false };
    await require('./file-care').saveVerified(filePath, buffer);
    return { saved: true, file: filePath, tasks: manifest.tasks, notes: manifest.notes, missingLessons: manifest.missingLessons,
      missingAttachments: manifest.missingAttachments, missingResults: manifest.missingResults };
  });
  bind('backup-restore', async () => {
    if (collectorRun || messengerNoteRun || draining) throw new CalendarError('쪽지를 가져오거나 정리하는 중입니다. 잠시 뒤 다시 눌러 주세요.');
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '되돌릴 백업 고르기', defaultPath: app.getPath('documents'), properties: ['openFile'], filters: [{ name: '백업 ZIP', extensions: ['zip'] }]
    });
    if (canceled || !filePaths?.[0]) return { restored: false };
    const stat = await fs.promises.stat(filePaths[0]);
    if (stat.size > require('./backup').MAX_ZIP_BYTES) throw new CalendarError('백업 파일이 너무 큽니다.');
    pausingCollector = true;
    try {
      await Promise.allSettled([collectorRun, chatRun]);
      const result = await store.restoreBackup(await fs.promises.readFile(filePaths[0]), async manifest => {
        const detail = [
          manifest.noteFiles === false && '쪽지 첨부파일을 제외한 백업입니다.',
          manifest.lessonFiles === false && '수업 자료 파일을 제외한 백업입니다.',
          manifest.resultFiles === false && '업무 결과 파일을 제외한 백업입니다.',
          manifest.missingAttachments.length && '빠진 쪽지 첨부 ' + manifest.missingAttachments.length + '개 (' + manifest.missingAttachments.slice(0, 5).join(', ') + ')',
          manifest.missingResults.length && '빠진 업무 결과 ' + manifest.missingResults.length + '개 (' + manifest.missingResults.slice(0, 5).join(', ') + ')',
          manifest.missingLessons > 0 && '백업할 때 찾지 못한 수업 자료가 있습니다.'
        ].filter(Boolean).join(' ');
        const answer = await dialog.showMessageBox(window, { type: 'question', message: '이 ZIP으로 되돌릴까요?',
          detail, buttons: ['되돌리기', '취소'], defaultId: 1, cancelId: 1 });
        return answer.response === 0;
      });
      if (result.canceled) return { restored: false };
      await loadLastChatCollection();
      scheduleAutoRefresh();
      await refresh();
      return { restored: true, safety: result.safety, missingLessons: result.manifest.missingLessons,
        missingAttachments: result.manifest.missingAttachments, missingResults: result.manifest.missingResults, aiReset: result.aiReset, snapshot: snapshot() };
    } finally {
      pausingCollector = false;
    }
  });
  bind('feedback', async message => {
    if (!feedback.feedbackAvailable()) throw new CalendarError('의견 보내기가 준비되지 않았습니다.');
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) throw new CalendarError('보낼 내용을 적어 주세요.');
    if (Date.now() - feedbackSentAt < 20000) throw new CalendarError('방금 보냈습니다. 잠시 뒤 다시 보내 주세요.');
    try { await feedback.sendFeedback(text, feedbackInfo()); }
    catch { throw new CalendarError('보내지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요. 쓴 글은 그대로 남겨 두었습니다.'); }
    feedbackSentAt = Date.now();
    return true;
  });
  bind('google-connect', async () => {
    try { await googleCalendar.connect(); } catch (error) { throw new CalendarError(error.message || '구글 캘린더에 연결하지 못했습니다.'); }
    return snapshot();
  });
  bind('google-disconnect', async removeCalendars => {
    try {
      await googleCalendar.disconnect({ removeCalendars: removeCalendars === true });
    } catch (error) {
      throw new CalendarError(error.message || '구글 캘린더 연결을 끊지 못했습니다.');
    }
    return snapshot();
  });
  bind('google-sync', async decision => {
    if (decision && (!['pc','google'].includes(decision.side) || !googleCalendar.view().conflicts.some(c => c.version === decision.version))) throw new CalendarError('일정이 바뀌었습니다. 다시 동기화해 주세요.');
    if (!googleCalendar.view().connected) throw new CalendarError('먼저 구글 캘린더에 연결해 주세요.');
    await googleCalendar.sync(decision);
    if (googleCalendar.view().error) throw new CalendarError(googleCalendar.view().error);
    return snapshot();
  });
  bind('login-start', enabled => {
    if (!loginStartAvailable()) throw new CalendarError('배포용 폴더에서 연 캘린더에서만 켤 수 있습니다.');
    app.setLoginItemSettings({ openAtLogin: !!enabled, path: launcherPath, args: [] });
    if (loginStartState().enabled !== !!enabled) throw new CalendarError('Windows 시작 프로그램에 등록하지 못했습니다. 학교 PC 정책을 확인해 주세요.');
    return snapshot();
  });
  // 바탕 화면 바로 가기: 배포 폴더의 실행기(아이콘 있음)를 가리킨다.
  bind('shortcut-create', async () => {
    if (!launcherPath || !fs.existsSync(launcherPath)) throw new CalendarError('배포용 폴더에서 연 캘린더에서만 바로 가기를 만들 수 있습니다.');
    const link = path.join(app.getPath('desktop'), `${messenger.editionName}.lnk`);
    const ok = shell.writeShortcutLink(link, fs.existsSync(link) ? 'replace' : 'create', {
      target: launcherPath, cwd: portableRoot, icon: icoPath, iconIndex: 0, description: messenger.appName, appUserModelId
    });
    if (!ok) throw new CalendarError('바로 가기를 만들지 못했습니다.');
    return { link };
  });
  bind('update-check', () => checkUpdate(true));
  bind('update-apply', applyUpdate);
  // 서룡판은 같은 저장소에 -seoryong 릴리스가 따로 있어 목록을 연다(최신 릴리스는 일반판).
  bind('update-page', () => shell.openExternal(seoryongEdition ? releases : goeEdition && update.version
    ? `${releases}/download/v${update.version}/goe-messenger-calendar-windows-x64-${update.version}.zip`
    : `${releases}/latest`));
  bind('whats-new-dismiss', () => { whatsNew = null; return snapshot(); });
  bind('changes', () => ({ version: app.getVersion(), changes: updater.changesBetween(CHANGES, null, app.getVersion()).slice(0, 5) }));
  bind('rules-resolve', async choice => changed(await store.resolveRules(choice)));
  bind('periods', async enabled => changed(await store.setShowPeriods(enabled)));
  // 수업 탭: 시간표·교시 시각·적용 기간 저장, 수업 메모·자료 연결, 자료 고르기·열기.
  bind('lessons-save', async input => changed(await store.setLessonPlan(input)));
  bind('lesson-record', async (id, input) => {
    await store.setLessonRecord(id, input);
    publish();
  });


  bind('lesson-timetable-pick', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '시간표 파일 고르기', properties: ['openFile'],
      filters: [{ name: '시간표(한글·엑셀·PDF·그림)', extensions: ['hwpx', 'hwp', 'xlsx', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
    });
    return canceled ? '' : filePaths[0];
  });
  bind('lesson-timetable-read', async source => {
    if (demo) throw new CalendarError('샘플에서는 쓸 수 없습니다.');
    const provider = store.aiProvider;
    const connection = apiProviders.get(provider);
    try {
      return await require('./timetable-file').readTimetableSource(source, {
        provider, apiKey: connection ? savedApiKey(connection) : undefined, codexExecutable: store.settings.codexExecutable,
        claudeExecutable: store.settings.claudeExecutable, signal: lifetime.signal, requestCodex: require('./refine').requestCodex,
        requestClaude: require('./claude-cli').requestClaude, requestApi: require('./ai-provider').requestApi, apiProviders
      });
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw new CalendarError(error?.code ? '파일을 읽지 못했어요. 파일이 있는지 확인해 주세요.' : error.message);
    }
  });
  bind('lesson-files-pick', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: '수업 자료 고르기', properties: ['openFile', 'multiSelections'] });
    return canceled ? [] : filePaths.slice(0, 30);
  });
  bind('lesson-files-add', async (id, paths) => {
    if (await store.addLessonFiles(id, paths)) publish();
  });
  bind('lesson-files-refresh', async id => {
    if (await store.refreshLessonFileTracks(id)) publish();
  });
  bind('lesson-file-open', async (id, index, previousPath, reveal, track) => {
    const result = await store.resolveLessonFile(id, index, previousPath, track);
    if (!result) return { missing: true };
    if (result.changed) publish();
    const filePath = result.path;
    if (reveal === true) { shell.showItemInFolder(filePath); return { revealed: true }; }
    const error = await shell.openPath(filePath);
    if (error) throw new CalendarError('자료를 열 수 없습니다. 연결 프로그램을 확인해 주세요.');
    return { revealed: false };
  });
  bind('lesson-file-relink', async (id, index, previousPath) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: '다시 연결할 수업 자료 고르기', properties: ['openFile'] });
    if (canceled || !filePaths[0]) return;
    await store.relinkLessonFile(id, index, previousPath, filePaths[0]);
    publish();
    return true;
  });
  bind('lesson-file-remove', async (id, index, previousPath) => {
    await store.removeLessonFile(id, index, previousPath);
    publish();
  });
  bind('external-ai-work-visibility', async enabled => {
    await store.setShowExternalAiWork(enabled);
    await mcpShare.publishLessons(store, enabled !== false).catch(() => {});
    return changed(snapshot());
  });
  bind('rules', async () => {
    const error = await shell.openPath(store.rulesPath);
    if (error) throw new CalendarError('정리 기준 파일을 열 수 없습니다.');
  });
  bind('project-agent-status', () => ({
    codex: !!app.getApplicationNameForProtocol('codex://threads/new'),
    claude: !!claudeCli.findClaude(store.settings.claudeExecutable),
    antigravity: !!findAntigravity()
  }));
  bind('check-mcp-bridge', () => mcpShare.checkBridge());
  bind('mcp-status', () => mcpShare.status());
  bind('polish-reply', async (id, intent) => {
    if (demo) throw new CalendarError('답장 다듬기는 일반 실행기에서 AI를 연결한 뒤 사용할 수 있습니다.');
    const provider = store.aiProvider;
    if (provider === 'none') throw new CalendarError('설정에서 AI를 연결한 뒤 답장을 다듬어 주세요.');
    const note = store.notes.get(store.getTask(id).noteId);
    if (store.inbox.status !== 'ready' || note?.verified !== true) throw new CalendarError('원문이 확인된 쪽지만 답장을 다듬을 수 있습니다.');
    if (repliesInProgress.has(id)) throw new CalendarError('이 쪽지의 답장을 다듬고 있습니다.');
    repliesInProgress.add(id);
    try {
      const connection = apiProviders.get(provider);
      return await polishReply(provider, withMaskingContext(note, store.notes), intent, {
        apiKey: connection ? savedApiKey(connection) : undefined,
        codexExecutable: store.settings.codexExecutable, claudeExecutable: store.settings.claudeExecutable,
        signal: lifetime.signal
      });
    } finally {
      repliesInProgress.delete(id);
    }
  });
  bind('list-work-projects', agent => {
    if (store.settings.showExternalAiWork === false) return [];
    return listWorkProjects(agent);
  });
  bind('pick-work-project', async () => {
    if (store.settings.showExternalAiWork === false) throw new CalendarError('설정 → AI 채팅에서 ‘AI 작업 메뉴·결과 보이기’를 켜 주세요.');
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'AI 업무를 시작할 프로젝트 폴더', defaultPath: store.settings.workProjectFolder, properties: ['openDirectory']
    });
    if (canceled || !filePaths?.[0]) return null;
    const folder = await fs.promises.realpath(filePaths[0]);
    pickedProjectFolders.add(folder);
    await store.setWorkProjectFolder(folder);
    publish();
    return folder;
  });
  const checkWorkProject = async input => {
    if (store.settings.showExternalAiWork === false) throw new CalendarError('설정 → AI 채팅에서 ‘AI 작업 메뉴·결과 보이기’를 켜 주세요.');
    if (input?.agent === 'codex' && !app.getApplicationNameForProtocol('codex://threads/new')) {
      throw new CalendarError('Codex 새 채팅을 열 앱을 찾을 수 없습니다. 설정의 ‘에이전트’에서 설치 안내를 확인해 주세요.');
    }
    if (input?.agent === 'claude' && !claudeCli.findClaude(store.settings.claudeExecutable)) {
      throw new CalendarError('Claude Code 실행 파일을 찾을 수 없습니다. 설정의 ‘에이전트’에서 설치 안내를 확인해 주세요.');
    }
    if (input?.agent === 'antigravity' && !findAntigravity()) {
      throw new CalendarError('Google Antigravity CLI를 찾을 수 없습니다. 설정의 ‘에이전트’에서 설치 안내를 확인해 주세요.');
    }
    const folder = input?.folder;
    if (!folder || (folder !== store.settings.workProjectFolder && !pickedProjectFolders.has(folder) &&
        !(await listWorkProjects(input.agent)).some(project => project.folder === folder))) {
      throw new CalendarError('업무를 시작할 프로젝트 폴더를 다시 골라 주세요.');
    }
    if (folder !== store.settings.workProjectFolder) {
      await store.setWorkProjectFolder(folder);
      publish();
    }
  };
  bind('start-work-project-batch', async (ids, input) => {
    await checkWorkProject(input);
    const result = await openProjectBatchHandoff({
      store, taskIds: ids, includeMemo: input.includeMemo !== false, bridge: input.selections === undefined ? null : mcpShare, selections: input.selections, projectDir: input.folder, agent: input.agent, instruction: input.instruction,
      openExternal: url => shell.openExternal(url)
    });
    const sent = `${projectAgents[result.agent]}에 쪽지 ${result.count}개를 보냈어요.`;
    return { message: result.skipped.length ? `${sent} 원문 확인 전인 ${result.skipped.length}개는 뺐어요.` : sent };
  });
  bind('start-work-project', async (id, input) => {
    await checkWorkProject(input);
    const { agent } = await openProjectHandoff({
      store, taskId: id, selection: input.attachments, includeMemo: input.includeMemo !== false, projectDir: input.folder, agent: input.agent, instruction: input.instruction,
      openExternal: url => shell.openExternal(url)
    });
    return { message: agent === 'codex' ? 'Codex 새 채팅에서 내용을 확인하고 전송하세요.'
      : `선택한 프로젝트에서 ${projectAgents[agent]} 터미널을 시작했습니다.` };
  });

  bind('ai-inbox-take', async () => {
    if (store.settings.showExternalAiWork === false) return { batches: [], lessons: [] };
    const results = await mcpShare.takeInbox(store);
    // 수업 메모는 채팅의 save_lesson_note로 오고, 수업 목록은 get_lessons가 읽도록 내놓는다(12/10).
    const lessons = await mcpShare.takeLessonNotes(store).catch(() => []);
    await mcpShare.publishLessons(store).catch(() => {});
    if (results.some(result => result.tasks.length) || lessons.length) publish();
    return { lessons, batches: results.map(({ source, tasks, skipped }) => ({ source, skipped, tasks: tasks.map(task => ({ id: task.id, title: task.title })) })) };
  });
  bind('mcp-share', (id, attachments) => mcpShare.publish(store, id, attachments));
  bind('mcp-revoke', id => mcpShare.revoke(id));
  bind('mcp-open', async id => {
    const error = await shell.openPath(await mcpShare.bundle(id));
    if (error) throw new CalendarError('공유한 업무 폴더를 열 수 없습니다.');
  });
  bind('mcp-copy-setup', async format => {
    const executables = format === 'ai-request' ? {
      codex: store.settings.codexExecutable || codexCli.installedPath(),
      claude: claudeCli.findClaude(store.settings.claudeExecutable)
    } : undefined;
    clipboard.writeText(await mcpShare.setup(format, executables));
  });
  // Codex·Claude Code에 앱이 직접 등록(12/10). 상태 확인은 등록을 바꾸지 않는다.
  const mcpClients = () => new McpClients(mcpShare.clientTarget(), chatExecutablePaths());
  bind('chat-access', async () => {
    if (!chatConnection) return null;
    await chatRestore;
    return { levels: chatConnection.status(), brity: !goeEdition, powerShell: !goeEdition && hasChatPowerShell() };
  });
  bind('apply-chat-access', async (client, level, allowSend) => {
    if (!chatConnection || closing) throw new CalendarError('실제 캘린더에서 연결해 주세요.');
    if (allowSend && (goeEdition || !hasChatPowerShell())) {
      throw new CalendarError('브리티에서 채팅 발송을 쓰려면 PowerShell 7 설치 후 캘린더를 다시 여세요.');
    }
    await chatRestore;
    return chatConnection.apply(client, level, allowSend);
  });
  bind('mcp-clients-status', () => mcpClients().status());
  bind('mcp-client-disconnect', async client => {
    if (!['codex','claude'].includes(client)) throw new CalendarError('연결할 앱을 확인해 주세요.');
    return mcpClients().disconnectMatching(client);
  });
  bind('mcp-clients-connect', async client => {
    if (client !== undefined && !['codex','claude'].includes(client)) throw new CalendarError('연결할 앱을 확인해 주세요.');
    await mcpShare.checkBridge();
    return mcpClients().connect(client);
  });
  bind('agent-work-start', (id, input) => {
    if (['downloading', 'installing'].includes(update.status)) throw new CalendarError('업데이트가 끝난 뒤 AI에 맡겨 주세요.');
    return noteWork.start(id, input);
  });
  bind('agent-work-state', id => noteWork.state(id));
  async function attachmentForSummary(id, index, expectedName) {
    if (!Number.isSafeInteger(index) || index < 0 || typeof expectedName !== 'string') {
      throw new CalendarError('목록에서 요약할 첨부를 다시 골라 주세요.');
    }
    const source = store.attachmentSummaryRecord(id, index);
    if (!source) throw new CalendarError('원문이 확인된 쪽지만 첨부를 요약할 수 있어요.');
    const detail = await store.detail(id);
    const selected = detail.note?.attachments.find(item => item.index === index);
    if (selected?.name !== expectedName) throw new CalendarError('첨부 목록이 바뀌었어요. 파일을 다시 골라 주세요.');
    return { source, selected };
  }

  async function savedAttachmentSummary(id, index, source, available = true) {
    const current = store.attachmentSummaryRecord(id, index);
    let stale = true;
    if (available && current?.key === source.key && current.noteDigest === source.saved.noteDigest) {
      try {
        const attachment = await store.attachment(id, index, { recovery: true });
        stale = attachment.missing || await attachmentSummaryDigest(attachment.path) !== source.saved.fileDigest;
      } catch { /* 저장된 요약은 파일을 찾지 못해도 보여 준다. */ }
    }
    const latest = store.attachmentSummaryRecord(id, index);
    const { summary, items } = source.saved.result;
    return { summary, items: items.map(({ title, detail, evidence, source }) => ({ title, detail, evidence, source })),
      stale: stale || latest?.key !== source.key || latest.noteDigest !== source.saved.noteDigest };
  }

  bind('attachment-summary', async (id, index, expectedName) => {
    const { source, selected } = await attachmentForSummary(id, index, expectedName);
    return source.saved ? savedAttachmentSummary(id, index, source, selected.available) : null;
  });

  bind('summarize-attachment', async (id, index, expectedName) => {
    if (demo || store.aiProvider === 'none') throw new CalendarError('일반 실행기의 설정에서 AI를 연결한 뒤 첨부를 요약해 주세요.');
    if (!Number.isSafeInteger(index) || index < 0 || typeof expectedName !== 'string' || !attachmentSummaryExtensions.has(path.extname(expectedName).toLowerCase())) {
      throw new CalendarError('목록에서 요약할 첨부를 다시 골라 주세요.');
    }
    const note = store.notes.get(store.getTask(id).noteId);
    const key = JSON.stringify([id, index]);
    if (attachmentSummaryInProgress.has(key)) throw new CalendarError('이 첨부를 요약하고 있어요.');
    attachmentSummaryInProgress.add(key);
    try {
      const provider = store.aiProvider;
      const connection = apiProviders.get(provider);
      const options = { provider, apiKey: connection ? savedApiKey(connection) : undefined, signal: lifetime.signal,
        codexExecutable: store.settings.codexExecutable, claudeExecutable: store.settings.claudeExecutable };
      const { source, selected } = await attachmentForSummary(id, index, expectedName);
      if (!selected.available) throw new CalendarError('저장된 첨부를 찾을 수 없어요. 파일 위치를 확인해 주세요.');
      const attachment = await store.attachment(id, index, { recovery: true });
      if (attachment.missing) throw new CalendarError('저장된 첨부를 찾을 수 없어요. 파일 위치를 확인해 주세요.');
      const extension = path.extname(attachment.path).toLowerCase();
      if (extension !== path.extname(expectedName).toLowerCase()) {
        throw new CalendarError('저장된 파일의 형식이 바뀌었어요. 첨부를 열어 확인해 주세요.');
      }
      const readText = extension === '.hwpx'
        ? require('./hwpx-text').readHwpxText
        : require('./document-text').readDocumentText;
      let text, fileDigest;
      try {
        fileDigest = await attachmentSummaryDigest(attachment.path);
        text = await readText(attachment.path);
        if (await attachmentSummaryDigest(attachment.path) !== fileDigest) {
          throw new CalendarError('읽는 동안 파일이 바뀌었어요. 저장한 뒤 다시 요약해 주세요.');
        }
      } catch (error) {
        throw new CalendarError(error.code ? '첨부 파일을 읽을 수 없어요. 파일 위치를 확인해 주세요.' : error.message);
      }
      const current = store.attachmentSummaryRecord(id, index);
      if (current?.key !== source.key || current.noteDigest !== source.noteDigest) {
        throw new CalendarError('읽는 동안 원문이 바뀌었어요. 첨부를 다시 골라 주세요.');
      }
      const result = await require('./hwpx-summary').summarizeHwpx({ ...options, text, note: withMaskingContext(note, store.notes) });
      const saved = { noteDigest: source.noteDigest, fileDigest, result };
      await store.saveAttachmentSummary(id, index, source, saved);
      return savedAttachmentSummary(id, index, { ...source, saved });
    } finally {
      attachmentSummaryInProgress.delete(key);
    }
  });
  bind('open-result-file', async (id, index, name, at) => {
    const task = store.getTask(id);
    const record = Array.isArray(task.resultFiles) && Number.isSafeInteger(index) && index >= 0 && task.resultFiles[index];
    const changed = '작성한 파일이 바뀌었습니다. 업무를 다시 열어 주세요.';
    if (!record || typeof name !== 'string' || typeof at !== 'string' ||
        record.name !== name || record.at !== at || typeof record.path !== 'string' ||
        path.basename(record.path) !== name) throw new CalendarError(changed);
    const { resultPath } = require('./chat-actions');
    const verified = await resultPath(store, task.id, record.path);
    if (verified !== record.path || store.getTask(id).resultFiles?.[index] !== record) throw new CalendarError(changed);
    if (await shell.openPath(verified)) throw new CalendarError('작성한 파일을 열 수 없습니다. 파일과 연결 프로그램을 확인해 주세요.');
  });
  bind('attachment', async (id, index, reveal, archive) => {
    const attachment = await store.attachment(id, index, { archive: archive === true, recovery: true });
    if (attachment.missing) return attachment;
    if (reveal === true || !attachment.direct) {
      shell.showItemInFolder(attachment.path);
      return { revealed: true };
    }
    const error = await shell.openPath(attachment.path);
    if (error) throw new CalendarError('첨부를 열 수 없습니다. 폴더에서 파일과 연결 프로그램을 확인해 주세요.');
    return { revealed: false };
  });
  bind('attachment-relink', async (id, index) => {
    const target = store.attachmentTarget(id, index);
    const expected = target?.task.downloadedAttachments?.find(copy => copy.source === target.item?.path);
    if (!expected) throw new CalendarError('다시 연결할 첨부를 찾지 못했습니다.');
    const result = await dialog.showOpenDialog(window, { title: '정리한 첨부 파일 고르기', properties: ['openFile'] });
    if (result.canceled || !result.filePaths[0]) return false;
    await store.relinkAttachment(id, index, expected, result.filePaths[0]);
    publish();
    return true;
  });

  bind('open-link', async href => {
    let url;
    try {
      url = new URL(href);
    } catch {
      throw new CalendarError('열 수 없는 주소입니다.');
    }
    if (!/^https?:$/.test(url.protocol) || href.length > 4000) throw new CalendarError('웹 주소만 열 수 있습니다.');
    await shell.openExternal(url.href);
  });
  bind('copy-text', async text => {
    if (!text || text.length > 200000) throw new CalendarError('복사할 글이 없습니다.');
    clipboard.writeText(text);
  });
  bind('copy-work', async id => {
    const inbox = store.notes;
    const { task, note } = await store.detail(id);
    if (task.chatSource) throw new CalendarError('대화방 업무는 캘린더에서 확인해 주세요.');
    clipboard.writeText(buildWorkPrompt(task, withMaskingContext(note, inbox)));
  });
}


function showContextMenu(params) {
  const items = [];
  const link = /^https?:/i.test(params.linkURL || '') ? params.linkURL : '';
  if (link) {
    items.push({ label: '브라우저로 열기', click: () => void shell.openExternal(link) },
      { label: '링크 주소 복사', click: () => clipboard.writeText(link) }, { type: 'separator' });
  }
  if (params.isEditable) {
    items.push({ role: 'undo', label: '실행 취소', enabled: params.editFlags.canUndo }, { type: 'separator' },
      { role: 'cut', label: '잘라내기', enabled: params.editFlags.canCut },
      { role: 'copy', label: '복사', enabled: params.editFlags.canCopy },
      { role: 'paste', label: '붙여넣기', enabled: params.editFlags.canPaste },
      { role: 'selectAll', label: '모두 선택' });
  } else if (params.selectionText.trim()) {
    items.push({ role: 'copy', label: '복사' });
  }
  while (items.at(-1)?.type === 'separator') items.pop();
  if (items.length && window && !window.isDestroyed()) Menu.buildFromTemplate(items).popup({ window });
}

function createWindow() {
  window = new BrowserWindow({
    title: messenger.appName, width: 1320, height: 960, minWidth: 440, minHeight: 560,
    backgroundColor: '#f2f3ee',
    icon: icoPath,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  if (process.platform === 'win32' && launcherPath && fs.existsSync(launcherPath)) {
    window.setAppDetails({
      appId: appUserModelId, appIconPath: icoPath, relaunchCommand: `"${launcherPath}"`, relaunchDisplayName: messenger.appName
    });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  window.webContents.on('context-menu', (_event, params) => showContextMenu(params));


  window.on('close', event => {
    if (closing || !tray) return;
    event.preventDefault();
    window.hide();
    if (!trayHintShown && Notification.isSupported()) {
      trayHintShown = true;
      showNotice(new Notification({ title: messenger.appName, icon: path.join(__dirname, 'assets', 'app.png'),
        body: '캘린더는 꺼지지 않고 작업 표시줄 오른쪽 트레이에서 계속 새 쪽지를 가져옵니다. 끄려면 트레이 아이콘을 오른쪽 클릭해 "종료"를 누르세요.' }));
    }
  });
  // Windows를 끄거나 로그아웃할 때는 막지 않는다.
  window.on('query-session-end', () => { closing = true; });
  window.on('session-end', () => { closing = true; });
  void window.loadFile(view);
}

let tray = null;
let trayHintShown = false;
function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (!window.isVisible()) window.show();
  if (window.isMinimized()) window.restore();
  window.focus();
}



function repairToastShortcut() {
  if (process.platform !== 'win32' || demo || !portableRoot) return;
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Electron.lnk');
  const same = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  try {
    if (!fs.existsSync(link)) return;
    const current = shell.readShortcutLink(link);
    if (!same(current.target, process.execPath)) return;
    if (same(current.icon, icoPath) && current.description === messenger.appName) return;
    shell.writeShortcutLink(link, 'update', { icon: icoPath, iconIndex: 0, description: messenger.appName });
  } catch { /* 바로 가기를 못 고쳐도 알림과 앱은 그대로 쓴다. */ }
}
function showNotice(note) {
  note.once('show', () => setTimeout(repairToastShortcut, 500));
  note.show();
}
function createTray() {
  try {
    tray = new Tray(icoPath);
  } catch {
    tray = null; // 트레이를 못 만들면 예전처럼 닫으면 꺼진다.
    return;
  }
  tray.setToolTip(messenger.appName);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '캘린더 열기', click: showWindow },
    { type: 'separator' },
    { label: '종료', click: () => app.quit() }
  ]));
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}




const AI_LABELS = { none: 'AI 없음', codex: 'Codex', claude: 'Claude Code', openai: 'OpenAI', anthropic: 'Claude API', factchat: '팩트챗' };
function feedbackInfo() {
  return [app.getVersion(), goeEdition ? (seoryongEdition ? 'GOE 서룡판' : 'GOE판') : seoryongEdition ? '서룡판' : '일반판', `Windows ${os.release()}`, AI_LABELS[store.aiProvider] ?? store.aiProvider, demo ? '샘플' : null].filter(Boolean).join(' · ');
}
let feedbackSentAt = 0;

const launcherPath = portableRoot ? path.join(portableRoot, launcherName) : null;
function loginStartAvailable() {
  return !demo && process.platform === 'win32' && !!launcherPath && fs.existsSync(launcherPath);
}
function loginStartState() {
  if (!loginStartAvailable()) return { available: false, enabled: false };
  try { return { available: true, enabled: app.getLoginItemSettings({ path: launcherPath, args: [] }).openAtLogin === true }; }
  catch { return { available: true, enabled: false }; }
}

// 작업 표시줄에서 캘린더 아이콘으로 묶이게 한다.
if (process.platform === 'win32') app.setAppUserModelId(appUserModelId);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(() => {
    void mcpShare.refreshInstalledBridges().catch(() => {});
    ready = (demo ? demo.seedDemo() : Promise.resolve()).then(() => store.init())
      .then(() => store.startFileTracking()).then(noteVersion).then(loadLastChatCollection).then(refresh);
    ready.then(() => googleCalendar.schedule(0)).catch(() => {});
    if (chatConnection) chatRestore = ready.then(() => chatConnection.restore()).catch(() => {});
    if (chatActionToken && !demo) {
      void ready.then(async () => {
        if (closing) return;
        chatActionServer = await require('./chat-live').startLive({
          token: chatActionToken, store, edition: mcpProduct, todayMeal, publish, allowSend: allowChatSend,
          collector: path.join(collectorOptions.scriptsDir, 'collect-notes.ps1')
        });
        if (closing) chatActionServer.close();
      }).catch(() => console.warn('캘린더의 선택적 채팅 편집 연결을 열지 못했습니다.'));
    }
    bindHandlers();
    createWindow();
    createTray();
    repairToastShortcut();
    // 자동 갱신이 켜져 있으면 켤 때 한 번 가져오고, 그 뒤로는 고른 주기마다 가져온다.
    void ready.then(() => {
      scheduleAutoRefresh();
      if (store.snapshot().autoRefresh.notes.enabled) void pollCollector();
      if (store.schoolNeedsRefresh()) void refreshSchoolSchedule();
    }).catch(() => {});
    schoolInterval = setInterval(() => {
      void ready.then(() => { if (store.schoolNeedsRefresh()) return refreshSchoolSchedule(); }).catch(() => {});
    }, 3_600_000);
    // 마감 알림: 켤 때와 10분마다 본다(하루 한 번만 띄움). 샘플에서는 띄우지 않는다.
    if (!demo) {
      void ready.then(() => setTimeout(() => void checkDeadlineAlert().catch(() => {}), 20_000)).catch(() => {});
      alertInterval = setInterval(() => void ready.then(checkDeadlineAlert).catch(() => {}), 600_000);
    }
    if (updatesEnabled) {
      void ready.then(() => setTimeout(() => void checkUpdate(), 15_000)).catch(() => {});
      updateInterval = setInterval(() => void checkUpdate(), UPDATE_EVERY);
    }
    // 30초마다 수집기 폴더의 파일만 다시 읽는다(브리티는 건드리지 않음).
    refreshInterval = setInterval(() => {
      void ready.then(() => refresh(undefined, true)).catch(() => {});
    }, 30_000);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (closing) return;
    closing = true;
    chatConnection?.close();
    chatActionServer?.close();
    clearInterval(refreshInterval);
    clearInterval(schoolInterval);
    clearInterval(alertInterval);
    clearInterval(updateInterval);
    clearInterval(noteTimer);
    clearInterval(chatTimer);
    clearTimeout(retryTimer);
    lifetime.abort();
    const pending = [manualReply?.close(), refreshRun, collectorRun, messengerNoteRun, chatRun, ...noteWork.pending(), store.fileMonitor && store.stopFileTracking()].filter(Boolean);
    if (pending.length) {
      event.preventDefault();
      void Promise.allSettled(pending).then(() => app.quit());
    }
  });
}
