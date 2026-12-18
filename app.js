/*!
 * my-boards-web — 내 보드 (업무 · 생활 · 사생활 노트)
 *
 * 정적 프런트엔드입니다. 공개 저장소(GitHub Pages)에 올라가므로
 * 개인정보·보드 내용·비밀값은 이 파일에 두지 않습니다.
 *  · 로그인: Google Identity Services ID 토큰 → POST /api/auth/google → 24시간 세션 토큰
 *  · 세션 토큰은 sessionStorage 에만 보관하고, API 가 401 이면 즉시 로그아웃합니다.
 *  · 보드 데이터: 인증된 ai-office-relay /api/boards (GET·PUT) 에만 저장
 *  · 변경 시 즉시 서버 동기화(디바운스) + 브라우저 localStorage 에 로그인 사용자별 로컬 백업
 */
(function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────── 설정
  var RAW_CONFIG = window.MY_BOARDS_CONFIG || {};
  var SESSION_KEY = 'my-boards.session';
  var THEME_KEY = 'my-boards.theme';
  var BACKUP_PREFIX = 'my-boards.backup.v1:';
  var BOARD_IDS = ['work', 'life', 'private'];
  var BOARD_LABELS = { work: '업무 보드', life: '생활 보드', private: '사생활 노트' };
  var BOARD_ICONS = { work: '💼', life: '🏡', private: '🔐' };
  var STATE_CYCLE = ['progress', 'wait', 'done'];
  var STATE_LABEL = { progress: '진행중', wait: '대기중', done: '완료' };
  var SYNC_DEBOUNCE_MS = 400;
  var IMPORT_MAX_BYTES = 1024 * 1024;
  var AUTH_RETRY_DELAY_MS = 1500;
  var AUTH_MAX_RETRIES = 1;

  var state = {
    session: null,
    active: 'work',
    boards: { work: null, life: null, private: null },
    search: { work: '', life: '', private: '' },
    lastMatches: { work: 0, life: 0, private: 0 },
    drafts: {},
    editing: null,
    editDraft: null,
    undo: null,
    dirty: {},
    inFlight: {},
    timers: {},
    syncKind: 'idle',
    syncText: '대기',
    modal: null,
    googleAttempts: 0,
    googleTimer: 0,
    toastTimer: 0,
    loaded: false
  };

  // ──────────────────────────────────────────────────────────────── 작은 도구
  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function genId(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function hhmmNow() {
    var d = new Date();
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function stampFile() {
    var d = new Date();
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  function mdhNow() {
    var d = new Date();
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function isPlaceholder(value) {
    var v = String(value || '').trim();
    if (!v) return true;
    return /YOUR_|your-relay|example\.com|^GOOGLE_CLIENT_ID$|^RELAY_BASE_URL$/i.test(v);
  }

  function googleClientId() {
    var v = String(RAW_CONFIG.GOOGLE_CLIENT_ID || '').trim();
    return isPlaceholder(v) ? '' : v;
  }

  function relayBaseUrl() {
    var v = String(RAW_CONFIG.RELAY_BASE_URL || '').trim().replace(/\/+$/, '');
    return isPlaceholder(v) ? '' : v;
  }

  // ───────────────────────────────────────────────────── 세션 (sessionStorage)
  function writeSession() {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.session)); } catch (err) { /* noop */ }
  }

  function readSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || !s.token) return null;
      if (s.exp && Date.now() > Number(s.exp)) return null;
      return s;
    } catch (err) {
      return null;
    }
  }

  function clearSessionStorage() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (err) { /* noop */ }
  }

  // ─────────────────────────────────────────────── 로컬 백업 (localStorage)
  function backupKey(boardId) {
    var email = (state.session && state.session.email) ? String(state.session.email).toLowerCase() : 'unknown';
    return BACKUP_PREFIX + email + ':' + boardId;
  }

  function writeBackup(boardId, entry) {
    if (!entry || !entry.data) return;
    try {
      localStorage.setItem(backupKey(boardId), JSON.stringify({
        savedAt: new Date().toISOString(),
        updatedAt: entry.updatedAt || null,
        data: entry.data
      }));
    } catch (err) {
      /* 저장 공간 초과·차단 시 화면은 계속 동작합니다. */
    }
  }

  function readBackup(boardId) {
    try {
      var raw = localStorage.getItem(backupKey(boardId));
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.data || typeof parsed.data !== 'object') return null;
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function hasBackups() {
    try {
      for (var i = 0; i < localStorage.length; i += 1) {
        var k = localStorage.key(i);
        if (k && k.indexOf(BACKUP_PREFIX) === 0) return true;
      }
    } catch (err) { /* noop */ }
    return false;
  }

  function purgeBackups() {
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i += 1) {
        var k = localStorage.key(i);
        if (k && k.indexOf(BACKUP_PREFIX) === 0) keys.push(k);
      }
      keys.forEach(function (k) { localStorage.removeItem(k); });
    } catch (err) { /* noop */ }
  }

  // ───────────────────────────────────────────────────────────────── 테마
  var THEME_ORDER = ['auto', 'light', 'dark'];
  var THEME_LABEL = { auto: '🖥 자동', light: '☀️ 라이트', dark: '🌙 다크' };

  function currentTheme() {
    try {
      var v = localStorage.getItem(THEME_KEY);
      return THEME_ORDER.indexOf(v) >= 0 ? v : 'auto';
    } catch (err) { return 'auto'; }
  }

  function applyTheme() {
    var t = currentTheme();
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    var btn = $('theme-btn');
    if (btn) {
      btn.textContent = THEME_LABEL[t];
      btn.title = '테마: ' + THEME_LABEL[t] + ' (누르면 바뀜)';
    }
  }

  function cycleTheme() {
    var cur = currentTheme();
    var next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
    try { localStorage.setItem(THEME_KEY, next); } catch (err) { /* noop */ }
    applyTheme();
  }

  // ─────────────────────────────────────────────────────── 데이터 정규화
  function normalizeBoard(raw) {
    var src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    var out = Object.assign({}, src);
    out.version = Number(src.version) || 1;
    out.title = typeof src.title === 'string' ? src.title : '';
    out.icon = typeof src.icon === 'string' ? src.icon : '';
    out.subtitle = typeof src.subtitle === 'string' ? src.subtitle : '';
    out.pill = typeof src.pill === 'string' ? src.pill : '';
    out.chips = Array.isArray(src.chips)
      ? src.chips.filter(function (c) { return c && typeof c === 'object'; }).map(function (c) {
          return { label: String(c.label || ''), value: String(c.value || ''), strong: Boolean(c.strong) };
        })
      : [];
    out.sections = Array.isArray(src.sections)
      ? src.sections.filter(function (s) { return s && typeof s === 'object'; }).map(normalizeSection)
      : [];
    return out;
  }

  function normalizeSection(raw) {
    var s = Object.assign({}, raw);
    s.id = String(raw.id || genId('sec'));
    s.title = typeof raw.title === 'string' ? raw.title : '';
    s.kind = (raw.kind === 'status' || raw.kind === 'check' || raw.kind === 'note' || raw.kind === 'status-group')
      ? raw.kind : 'note';
    s.badge = typeof raw.badge === 'string' ? raw.badge : '';
    s.wide = Boolean(raw.wide);
    s.countUnit = typeof raw.countUnit === 'string' ? raw.countUnit : '';
    s.blocks = Array.isArray(raw.blocks)
      ? raw.blocks.filter(function (b) { return b && typeof b === 'object'; }).map(function (b) {
          var out = Object.assign({}, b);
          out.title = String(b.title == null ? '' : b.title);
          out.lines = Array.isArray(b.lines) ? b.lines.map(function (l) { return String(l); }) : [];
          return out;
        })
      : [];
    s.statusGroups = Array.isArray(raw.statusGroups)
      ? raw.statusGroups.filter(function (g) { return g && typeof g === 'object'; }).map(function (g) {
          var out = Object.assign({}, g);
          out.key = String(g.key || genId('grp'));
          out.title = String(g.title == null ? '' : g.title);
          out.desc = String(g.desc == null ? '' : g.desc);
          out.options = Array.isArray(g.options) ? g.options.map(function (o) { return String(o); }) : [];
          out.value = String(g.value == null ? '' : g.value);
          return out;
        })
      : [];
    s.items = Array.isArray(raw.items)
      ? raw.items.filter(function (i) { return i && typeof i === 'object'; }).map(normalizeItem)
      : [];
    s.add = (raw.add && typeof raw.add === 'object') ? Object.assign({}, raw.add) : null;
    return s;
  }

  function normalizeItem(raw) {
    var it = Object.assign({}, raw);
    it.id = String(raw.id || genId('it'));
    it.title = String(raw.title == null ? '' : raw.title);
    it.sub = String(raw.sub == null ? '' : raw.sub);
    it.tag = String(raw.tag == null ? '' : raw.tag);
    it.tagWarn = Boolean(raw.tagWarn);
    it.state = STATE_CYCLE.indexOf(raw.state) >= 0 ? raw.state : 'progress';
    it.done = Boolean(raw.done);
    return it;
  }

  function touch(item) {
    item.updatedAt = new Date().toISOString();
  }

  function nextState(cur) {
    var i = STATE_CYCLE.indexOf(cur);
    return STATE_CYCLE[(i + 1) % STATE_CYCLE.length];
  }

  function findSection(boardData, sectionId) {
    if (!boardData || !Array.isArray(boardData.sections)) return null;
    for (var i = 0; i < boardData.sections.length; i += 1) {
      if (boardData.sections[i].id === sectionId) return boardData.sections[i];
    }
    return null;
  }

  // ────────────────────────────────────────────────────────────────── API
  function ApiError(status, message) {
    this.status = status;
    this.message = message || '';
  }

  function api(method, path, body) {
    var base = relayBaseUrl();
    if (!base) return Promise.reject(new ApiError(0, 'RELAY_BASE_URL 이 설정되지 않았어요.'));
    var headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (state.session && state.session.token) headers.Authorization = 'Bearer ' + state.session.token;
    return fetch(base + path, {
      method: method,
      headers: headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }).then(function (res) {
      if (res.status === 401) throw new ApiError(401, '세션이 만료됐어요.');
      if (!res.ok) throw new ApiError(res.status, '요청을 처리하지 못했어요 (' + res.status + ')');
      return res.json();
    }, function () {
      throw new ApiError(0, '서버에 연결하지 못했어요.');
    });
  }

  // ───────────────────────────────────────────────────────── 동기화 상태 표시
  function setSync(kind, text) {
    state.syncKind = kind;
    state.syncText = text;
    var node = $('sync');
    if (!node) return;
    node.className = 'sync sync-' + kind;
    node.textContent = text;
    node.title = kind === 'error' ? '눌러서 다시 시도' : text;
    node.disabled = kind !== 'error';
  }

  function anyPending() {
    return BOARD_IDS.some(function (id) { return state.dirty[id] || state.inFlight[id]; });
  }

  function markDirty(boardId) {
    state.dirty[boardId] = true;
    var b = state.boards[boardId];
    if (b && b.data) writeBackup(boardId, b);
    setSync('saving', '저장 중…');
    scheduleSync(boardId);
  }

  function scheduleSync(boardId) {
    window.clearTimeout(state.timers[boardId]);
    state.timers[boardId] = window.setTimeout(function () { flushBoard(boardId); }, SYNC_DEBOUNCE_MS);
  }

  function flushBoard(boardId) {
    if (state.inFlight[boardId]) return;
    var b = state.boards[boardId];
    if (!b || !b.data) return;
    if (!state.session) return;
    state.dirty[boardId] = false;
    state.inFlight[boardId] = true;
    api('PUT', '/api/boards/' + boardId, b.data).then(function (res) {
      state.inFlight[boardId] = false;
      if (res && res.updated_at) state.boards[boardId].updatedAt = res.updated_at;
      writeBackup(boardId, state.boards[boardId]);
      if (state.dirty[boardId]) {
        scheduleSync(boardId);
        return;
      }
      if (anyPending()) {
        setSync('saving', '저장 중…');
      } else {
        setSync('saved', '✓ 저장됨 ' + hhmmNow());
      }
      renderMeta();
    }, function (err) {
      state.inFlight[boardId] = false;
      if (err && err.status === 401) { handleUnauthorized(); return; }
      state.dirty[boardId] = true;
      setSync('error', '⚠ 저장 실패 · 다시 시도');
    });
  }

  function retrySync() {
    if (state.syncKind !== 'error' || !state.session) return;
    var anyData = BOARD_IDS.some(function (id) { return state.boards[id] && state.boards[id].data; });
    if (!anyData) { loadBoards(); return; }
    BOARD_IDS.forEach(function (id) {
      if (state.dirty[id]) {
        window.clearTimeout(state.timers[id]);
        flushBoard(id);
      }
    });
  }

  // ─────────────────────────────────────────────────────── 데이터 불러오기
  function loadBoards() {
    setSync('saving', '불러오는 중…');
    return api('GET', '/api/boards').then(function (res) {
      var boards = (res && res.boards) || {};
      var recovered = false;
      BOARD_IDS.forEach(function (id) {
        var entry = boards[id];
        if (entry && entry.data && typeof entry.data === 'object') {
          state.boards[id] = { data: normalizeBoard(entry.data), updatedAt: entry.updated_at || null };
          writeBackup(id, state.boards[id]);
        } else {
          var cached = readBackup(id);
          if (cached && cached.data) {
            state.boards[id] = { data: normalizeBoard(cached.data), updatedAt: cached.updatedAt || null };
            state.dirty[id] = true;
            recovered = true;
          } else {
            state.boards[id] = { data: null, updatedAt: null };
          }
        }
      });
      state.loaded = true;
      renderBoard();
      if (recovered) {
        setSync('saving', '로컬 백업을 서버로 올리는 중…');
        BOARD_IDS.forEach(function (id) { if (state.dirty[id]) scheduleSync(id); });
      } else {
        setSync('saved', '✓ 저장됨 ' + hhmmNow());
      }
    }, function (err) {
      if (err && err.status === 401) { handleUnauthorized(); return; }
      var any = false;
      BOARD_IDS.forEach(function (id) {
        var cached = readBackup(id);
        if (cached && cached.data) {
          state.boards[id] = { data: normalizeBoard(cached.data), updatedAt: cached.updatedAt || null };
          any = true;
        } else {
          state.boards[id] = { data: null, updatedAt: null };
        }
      });
      state.loaded = true;
      renderBoard();
      setSync('error', any ? '⚠ 서버 연결 실패 · 로컬 백업 표시 중' : '⚠ 서버 연결 실패 · 다시 시도');
    });
  }

  function commit(boardId) {
    markDirty(boardId);
    renderBoard();
  }

  // ─────────────────────────────────────────────────────────── 로그인 게이트
  function setupGoogle() {
    var box = $('google-button');
    if (!box) return;
    box.textContent = '';
    window.clearTimeout(state.googleTimer);

    var configBox = $('gate-config');
    var problems = [];
    if (!relayBaseUrl()) problems.push('config.js 의 RELAY_BASE_URL 을 중계 서버 주소로 바꿔 주세요.');
    if (!googleClientId()) problems.push('config.js 의 GOOGLE_CLIENT_ID 를 Google OAuth 클라이언트 ID 로 바꿔 주세요.');
    if (problems.length) {
      configBox.textContent = problems.join(' ');
      configBox.hidden = false;
      return;
    }
    configBox.hidden = true;

    var gsi = window.google && window.google.accounts && window.google.accounts.id;
    if (!gsi) {
      state.googleAttempts += 1;
      if (state.googleAttempts > 14) {
        $('gate-message').textContent = 'Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인하고 다시 시도해 주세요.';
        $('gate-retry').hidden = false;
        return;
      }
      state.googleTimer = window.setTimeout(setupGoogle, 700);
      return;
    }
    state.googleAttempts = 0;

    try {
      gsi.initialize({
        client_id: googleClientId(),
        callback: handleGoogleCredential,
        ux_mode: 'popup',
        auto_select: false,
        cancel_on_tap_outside: true
      });
    } catch (err) {
      $('gate-message').textContent = 'Google 로그인 초기화에 실패했어요. 다시 시도해 주세요.';
      $('gate-retry').hidden = false;
      return;
    }
    try {
      gsi.renderButton(box, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', width: 280 });
    } catch (err) {
      $('gate-message').textContent = 'Google 로그인 버튼을 만들지 못했어요. 다시 시도해 주세요.';
      $('gate-retry').hidden = false;
    }
  }

  // Render 무료 플랜 슬립(Cold Start)을 로그인 전에 미리 깨워 둡니다. 실패해도 무시합니다.
  function warmUpRelay() {
    var base = relayBaseUrl();
    if (!base) return;
    try {
      fetch(base + '/health', { cache: 'no-store' }).catch(function () { /* 슬립 깨우기 실패는 무시 */ });
    } catch (err) { /* noop */ }
  }

  function readErrorDetail(res) {
    return res.json().then(function (body) {
      if (!body || typeof body !== 'object' || body.detail == null) return '';
      return typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    }, function () { return ''; });
  }

  function authDetailSuffix(status, detail) {
    var parts = [];
    parts.push(status ? 'HTTP ' + status : '네트워크 오류');
    if (detail) parts.push(String(detail));
    return ' (' + parts.join(' · ') + ')';
  }

  function handleGoogleCredential(response) {
    var idToken = response && response.credential;
    if (!idToken) return;
    $('gate-message').textContent = '로그인 확인 중…';
    $('gate-retry').hidden = true;
    var base = relayBaseUrl();
    if (!base) { setupGoogle(); return; }

    var attempt = 0;
    var lastStatus = 0;
    var lastDetail = '';

    function reportFailure() {
      $('gate-message').textContent = '로그인하지 못했어요. 잠시 후 다시 시도해 주세요.' + authDetailSuffix(lastStatus, lastDetail);
      $('gate-retry').hidden = false;
    }

    function retryOrFail() {
      if (attempt < AUTH_MAX_RETRIES) {
        attempt += 1;
        $('gate-message').textContent = '서버를 준비하는 중이에요… 잠시 후 자동으로 다시 시도합니다.';
        window.setTimeout(attemptAuth, AUTH_RETRY_DELAY_MS);
        return;
      }
      reportFailure();
    }

    function attemptAuth() {
      fetch(base + '/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: idToken }),
        cache: 'no-store'
      }).then(function (res) {
        if (res.status === 403) {
          return readErrorDetail(res).then(function (detail) {
            $('gate-message').textContent = '이 Google 계정으로는 사용할 수 없어요. 허용된 계정으로 로그인해 주세요.' + authDetailSuffix(403, detail);
            $('gate-retry').hidden = false;
          });
        }
        if (res.status >= 500) {
          lastStatus = res.status;
          return readErrorDetail(res).then(function (detail) {
            lastDetail = detail;
            retryOrFail();
          });
        }
        if (!res.ok) {
          lastStatus = res.status;
          return readErrorDetail(res).then(function (detail) {
            lastDetail = detail;
            reportFailure();
          });
        }
        return res.json().then(function (data) {
          if (!data || !data.token) {
            lastStatus = res.status;
            lastDetail = '응답에 세션 토큰이 없어요';
            reportFailure();
            return;
          }
          state.session = {
            token: data.token,
            email: data.email || '',
            name: data.name || '',
            picture: data.picture || null,
            exp: Date.now() + (Number(data.expires_in) || 86400) * 1000
          };
          writeSession();
          enterApp();
        }, function () {
          lastStatus = res.status;
          lastDetail = '응답을 해석하지 못했어요';
          reportFailure();
        });
      }, function () {
        lastStatus = 0;
        lastDetail = '';
        retryOrFail();
      });
    }

    attemptAuth();
  }

  function showGate() {
    $('app').hidden = true;
    $('gate').hidden = false;
    warmUpRelay();
  }

  function enterApp() {
    $('gate').hidden = true;
    $('app').hidden = false;
    var me = $('me');
    if (me) me.textContent = state.session && state.session.email ? state.session.email : '';
    state.active = 'work';
    state.editing = null;
    state.editDraft = null;
    state.undo = null;
    state.drafts = {};
    state.search = { work: '', life: '', private: '' };
    $('search-input').value = '';
    document.body.setAttribute('data-board', 'work');
    renderBoard();
    loadBoards();
  }

  function handleUnauthorized() {
    doLogout('expired');
  }

  function doLogout(reason) {
    BOARD_IDS.forEach(function (id) { window.clearTimeout(state.timers[id]); });
    state.timers = {};
    state.dirty = {};
    state.inFlight = {};
    state.session = null;
    clearSessionStorage();
    state.boards = { work: null, life: null, private: null };
    state.active = 'work';
    state.editing = null;
    state.editDraft = null;
    state.undo = null;
    state.loaded = false;
    hideToast();
    closeModal();
    document.body.removeAttribute('data-board');
    $('google-button').textContent = '';
    $('gate-retry').hidden = true;
    showGate();

    if (reason === 'expired') {
      $('gate-message').textContent = '세션이 만료되어 로그아웃되었습니다. 다시 로그인해 주세요.';
      $('gate-expired-text').textContent = hasBackups()
        ? '이 기기의 브라우저 저장소에 로컬 백업이 남아 있습니다. 공용 기기라면 삭제하세요.'
        : '';
    } else {
      $('gate-message').textContent = '로그아웃되었습니다. 다시 로그인해 주세요.';
      $('gate-expired-text').textContent = hasBackups() ? '이 기기의 로컬 백업이 남아 있습니다.' : '';
    }
    $('gate-expired').hidden = !hasBackups();
    setupGoogle();
  }

  // ─────────────────────────────────────────────────────────── 모달 · 토스트
  function openModal(opts) {
    state.modal = opts || {};
    $('modal-title').textContent = state.modal.title || '';
    $('modal-text').textContent = state.modal.text || '';
    if (state.modal.check) {
      $('modal-check').hidden = false;
      $('modal-checkbox').checked = Boolean(state.modal.check.checked);
      $('modal-check-label').textContent = state.modal.check.label || '';
    } else {
      $('modal-check').hidden = true;
    }
    $('modal-ok').textContent = state.modal.okLabel || '확인';
    $('modal-cancel').textContent = state.modal.cancelLabel || '취소';
    $('modal').hidden = false;
    $('modal-ok').focus();
  }

  function closeModal() {
    state.modal = null;
    $('modal').hidden = true;
  }

  function confirmModalOk() {
    var m = state.modal;
    var checked = $('modal-checkbox').checked;
    closeModal();
    if (m && typeof m.onOk === 'function') m.onOk(checked);
  }

  function confirmModalCancel() {
    var m = state.modal;
    closeModal();
    if (m && typeof m.onCancel === 'function') m.onCancel();
  }

  function showToast(text, actionLabel, actionFn, ms) {
    $('toast-text').textContent = text;
    var btn = $('toast-action');
    if (actionLabel && typeof actionFn === 'function') {
      btn.textContent = actionLabel;
      btn.hidden = false;
      btn.onclick = function () { hideToast(); actionFn(); };
    } else {
      btn.hidden = true;
      btn.onclick = null;
    }
    $('toast').hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(hideToast, ms || 3200);
  }

  function hideToast() {
    window.clearTimeout(state.toastTimer);
    var t = $('toast');
    if (t) t.hidden = true;
  }

  // ─────────────────────────────────────────────────────────── 화면 그리기
  function renderTabs() {
    var tabs = document.querySelectorAll('.tab');
    Array.prototype.forEach.call(tabs, function (tab) {
      var id = tab.getAttribute('data-board');
      var on = id === state.active;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
    });
  }

  function renderBoardHead(boardId, b) {
    var d = b && b.data;
    var icon = (d && d.icon) || BOARD_ICONS[boardId] || '';
    var title = (d && d.title) || BOARD_LABELS[boardId] || '';
    $('board-title').textContent = (icon ? icon + ' ' : '') + title;

    var sub = (d && d.subtitle) || '';
    var subEl = $('board-subtitle');
    subEl.textContent = sub;
    subEl.hidden = !sub;

    var chips = $('board-chips');
    chips.textContent = '';
    if (d && d.pill) chips.appendChild(el('span', 'pill-badge', d.pill));
    var list = (d && Array.isArray(d.chips)) ? d.chips : [];
    list.forEach(function (c) {
      if (!c || (!c.label && !c.value)) return;
      var chip = el('span', 'chip');
      if (c.label) chip.appendChild(document.createTextNode(c.label + ' '));
      if (c.value) chip.appendChild(el('strong', '', c.value));
      chips.appendChild(chip);
    });
  }

  function renderMeta() {
    var boardId = state.active;
    var b = state.boards[boardId];
    var parts = [];
    if (b && b.data) {
      if (b.updatedAt) parts.push('서버 마지막 저장 ' + fmtDateTime(b.updatedAt));
      else parts.push('서버 저장 대기 중');
    } else {
      parts.push('아직 저장된 내용이 없습니다');
    }
    var q = (state.search[boardId] || '').trim();
    if (q) parts.push('검색 결과 ' + (state.lastMatches[boardId] || 0) + '개');
    $('board-meta').textContent = parts.join(' · ');
  }

  function itemMatches(it, q) {
    return [it.title, it.sub, it.tag].some(function (v) {
      return v && String(v).toLowerCase().indexOf(q) >= 0;
    });
  }

  function blockMatches(bl, q) {
    var parts = [bl.title].concat(Array.isArray(bl.lines) ? bl.lines : []);
    return parts.some(function (v) { return v && String(v).toLowerCase().indexOf(q) >= 0; });
  }

  function groupMatches(g, q) {
    var parts = [g.title, g.desc, g.value].concat(Array.isArray(g.options) ? g.options : []);
    return parts.some(function (v) { return v && String(v).toLowerCase().indexOf(q) >= 0; });
  }

  function renderBlock(bl) {
    var box = el('div', 'block-box');
    if (bl.title) box.appendChild(el('strong', 'block-title', bl.title));
    (Array.isArray(bl.lines) ? bl.lines : []).forEach(function (line) {
      box.appendChild(el('div', 'block-line', line));
    });
    return box;
  }

  function renderStatusGroup(boardId, g) {
    var box = el('div', 'block-box');
    if (g.title) box.appendChild(el('strong', 'block-title', g.title));
    if (g.desc) box.appendChild(el('div', 'block-line', g.desc));
    var row = el('div', 'pill-row');
    (Array.isArray(g.options) ? g.options : []).forEach(function (opt) {
      var active = opt === g.value;
      var btn = el('button', 'pill' + (active ? ' is-active' : ''), opt);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.addEventListener('click', function () {
        if (g.value === opt) return;
        g.value = opt;
        commit(boardId);
      });
      row.appendChild(btn);
    });
    box.appendChild(row);
    return box;
  }

  function renderEditor(boardId, section, item) {
    var d = state.editDraft || { title: item.title || '', sub: item.sub || '', tag: item.tag || '' };
    var row = el('div', 'item is-editing');
    row.setAttribute('data-item', item.id);
    var form = el('form', 'edit-form');
    form.autocomplete = 'off';

    var titleInput = el('input', 'edit-input edit-title');
    titleInput.type = 'text';
    titleInput.value = d.title || '';
    titleInput.placeholder = '제목';
    titleInput.setAttribute('aria-label', '제목');
    titleInput.setAttribute('data-edit-field', 'title');
    titleInput.addEventListener('input', function () { state.editDraft.title = titleInput.value; });

    var subInput = el('input', 'edit-input edit-sub');
    subInput.type = 'text';
    subInput.value = d.sub || '';
    subInput.placeholder = '메모 · 부제 (선택)';
    subInput.setAttribute('aria-label', '메모');
    subInput.addEventListener('input', function () { state.editDraft.sub = subInput.value; });

    var tagInput = null;
    if (section.kind === 'check') {
      tagInput = el('input', 'edit-input edit-tag');
      tagInput.type = 'text';
      tagInput.value = d.tag || '';
      tagInput.placeholder = '태그 (선택)';
      tagInput.setAttribute('aria-label', '태그');
      tagInput.addEventListener('input', function () { state.editDraft.tag = tagInput.value; });
    }

    form.appendChild(titleInput);
    form.appendChild(subInput);
    if (tagInput) form.appendChild(tagInput);

    var actions = el('div', 'edit-actions');
    var save = el('button', 'btn btn-primary btn-sm', '저장');
    save.type = 'submit';
    var cancel = el('button', 'btn btn-ghost btn-sm', '취소');
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      state.editing = null;
      state.editDraft = null;
      renderBoard();
    });
    actions.appendChild(cancel);
    actions.appendChild(save);
    form.appendChild(actions);

    [titleInput, subInput, tagInput].forEach(function (inp) {
      if (!inp) return;
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          state.editing = null;
          state.editDraft = null;
          renderBoard();
        }
      });
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var title = String((state.editDraft && state.editDraft.title) || '').trim();
      if (!title) {
        showToast('제목을 입력해 주세요.');
        titleInput.focus();
        return;
      }
      item.title = title;
      item.sub = String((state.editDraft && state.editDraft.sub) || '').trim();
      if (section.kind === 'check') item.tag = String((state.editDraft && state.editDraft.tag) || '').trim();
      touch(item);
      state.editing = null;
      state.editDraft = null;
      commit(boardId);
    });

    row.appendChild(form);
    return row;
  }

  function renderItem(boardId, section, item) {
    var ed = state.editing;
    if (ed && ed.boardId === boardId && ed.sectionId === section.id && ed.itemId === item.id) {
      return renderEditor(boardId, section, item);
    }
    var kind = section.kind || 'note';
    var done = kind === 'status' ? item.state === 'done' : !!item.done;
    var row = el('div', 'item' + (done ? ' is-done' : ''));
    row.setAttribute('data-item', item.id);

    if (kind === 'status') {
      var st = STATE_LABEL[item.state] ? item.state : 'progress';
      var sbtn = el('button', 'status-btn ' + st, STATE_LABEL[st]);
      sbtn.type = 'button';
      sbtn.title = '상태 바꾸기 (진행중 → 대기중 → 완료)';
      sbtn.setAttribute('aria-label', (item.title || '항목') + ' 상태 ' + STATE_LABEL[st] + '. 눌러서 바꾸기');
      sbtn.addEventListener('click', function () {
        item.state = nextState(st);
        touch(item);
        commit(boardId);
      });
      row.appendChild(sbtn);
    } else {
      var cb = el('button', 'check-btn' + (kind === 'note' ? ' is-round' : ''), done ? '✓' : '');
      cb.type = 'button';
      cb.setAttribute('role', 'checkbox');
      cb.setAttribute('aria-checked', done ? 'true' : 'false');
      cb.setAttribute('aria-label', (item.title || '항목') + (done ? ' 완료 해제' : ' 완료 표시'));
      cb.addEventListener('click', function () {
        item.done = !item.done;
        touch(item);
        commit(boardId);
      });
      row.appendChild(cb);
    }

    var body = el('div', 'item-body');
    var title = el('div', 'item-title');
    if (item.tag) title.appendChild(el('span', 'tag' + (item.tagWarn ? ' warn' : ''), item.tag));
    title.appendChild(document.createTextNode(item.title || '(제목 없음)'));
    body.appendChild(title);
    if (item.sub) body.appendChild(el('div', 'item-sub', item.sub));
    row.appendChild(body);

    var tools = el('div', 'item-tools');
    var editBtn = el('button', 'tool-btn', '✎');
    editBtn.type = 'button';
    editBtn.title = '수정';
    editBtn.setAttribute('aria-label', (item.title || '항목') + ' 수정');
    editBtn.addEventListener('click', function () {
      state.editing = { boardId: boardId, sectionId: section.id, itemId: item.id };
      state.editDraft = { title: item.title || '', sub: item.sub || '', tag: item.tag || '' };
      renderBoard();
      var field = document.querySelector('[data-edit-field="title"]');
      if (field) { field.focus(); field.select(); }
    });
    var delBtn = el('button', 'tool-btn is-del', '×');
    delBtn.type = 'button';
    delBtn.title = '삭제';
    delBtn.setAttribute('aria-label', (item.title || '항목') + ' 삭제');
    delBtn.addEventListener('click', function () { deleteItem(boardId, section.id, item.id); });
    tools.appendChild(editBtn);
    tools.appendChild(delBtn);
    row.appendChild(tools);
    return row;
  }

  function renderAddRow(boardId, section) {
    var cfg = section.add || {};
    var key = boardId + '|' + section.id;
    var form = el('form', 'add-row');
    form.autocomplete = 'off';
    var input = el('input', 'add-input');
    input.type = 'text';
    input.placeholder = cfg.placeholder || '새 항목 추가...';
    input.setAttribute('aria-label', (section.title || '항목') + ' 새 항목');
    input.value = state.drafts[key] || '';
    input.addEventListener('input', function () { state.drafts[key] = input.value; });
    var btn = el('button', 'btn btn-primary add-btn', cfg.button || '추가');
    btn.type = 'submit';
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      addItem(boardId, section, input);
    });
    form.appendChild(input);
    form.appendChild(btn);
    return form;
  }

  function renderSection(boardId, section, q) {
    var kind = section.kind || 'note';
    var allItems = Array.isArray(section.items) ? section.items : [];
    var allBlocks = Array.isArray(section.blocks) ? section.blocks : [];
    var allGroups = Array.isArray(section.statusGroups) ? section.statusGroups : [];

    var items = allItems;
    var blocks = allBlocks;
    var groups = allGroups;
    var matches = 0;
    if (q) {
      items = allItems.filter(function (it) { return itemMatches(it, q); });
      blocks = allBlocks.filter(function (bl) { return blockMatches(bl, q); });
      groups = allGroups.filter(function (g) { return groupMatches(g, q); });
      if (!items.length && !blocks.length && !groups.length) return null;
      matches = items.length + blocks.length + groups.length;
    }

    var card = el('section', 'card' + (section.wide ? ' card-wide' : ''));
    card.setAttribute('data-section', section.id);

    var head = el('div', 'card-head');
    var h2 = el('h2', 'card-title');
    h2.appendChild(el('span', 'card-title-text', section.title || ''));
    if (section.badge) h2.appendChild(el('span', 'sub-tag', section.badge));
    head.appendChild(h2);
    if (section.countUnit) {
      var remaining = allItems.filter(function (it) {
        return kind === 'status' ? it.state !== 'done' : !it.done;
      }).length;
      head.appendChild(el('span', 'count', remaining + section.countUnit));
    }
    card.appendChild(head);

    blocks.forEach(function (bl) { card.appendChild(renderBlock(bl)); });
    groups.forEach(function (g) { card.appendChild(renderStatusGroup(boardId, g)); });

    if (kind !== 'status-group') {
      var list = el('div', 'list');
      items.forEach(function (it) { list.appendChild(renderItem(boardId, section, it)); });
      if (!items.length && !q) list.appendChild(el('p', 'empty-inline', '아직 항목이 없습니다. 아래에서 추가해 보세요.'));
      card.appendChild(list);
      if (section.add) card.appendChild(renderAddRow(boardId, section));
    }
    return { el: card, matches: matches };
  }

  function renderEmptyState(boardId) {
    var card = el('div', 'card empty-card');
    card.appendChild(el('p', '', '이 보드에는 아직 저장된 내용이 없습니다. 백업 JSON 파일을 가져와 채울 수 있어요.'));
    var btn = el('button', 'btn btn-soft', '⬆ JSON 가져오기');
    btn.type = 'button';
    btn.addEventListener('click', function () { $('import-file').click(); });
    card.appendChild(btn);
    return card;
  }

  function renderBoard() {
    var boardId = state.active;
    var b = state.boards[boardId];
    document.body.setAttribute('data-board', boardId);
    renderTabs();
    renderBoardHead(boardId, b);

    var host = $('board');
    host.textContent = '';
    if (!b || !b.data) {
      state.lastMatches[boardId] = 0;
      renderMeta();
      host.appendChild(renderEmptyState(boardId));
      return;
    }

    var q = (state.search[boardId] || '').trim().toLowerCase();
    var matches = 0;
    var shown = 0;
    b.data.sections.forEach(function (section) {
      var res = renderSection(boardId, section, q);
      if (!res) return;
      matches += res.matches;
      shown += 1;
      host.appendChild(res.el);
    });
    state.lastMatches[boardId] = matches;

    if (q && shown === 0) {
      var empty = el('div', 'card empty-card');
      empty.appendChild(el('p', '', '‘' + (state.search[boardId] || '').trim() + '’ 와 일치하는 항목이 없습니다.'));
      host.appendChild(empty);
    }
    renderMeta();
  }

  // ─────────────────────────────────────────────────────────── 사용자 동작
  function addItem(boardId, section, input) {
    var b = state.boards[boardId];
    if (!b || !b.data) return;
    var val = String(input.value || '').trim();
    if (!val) { input.focus(); return; }
    var cfg = section.add || {};
    var kind = section.kind || 'note';
    var item = {
      id: genId('c'),
      title: val,
      sub: '',
      done: false,
      state: kind === 'status' ? (STATE_LABEL[cfg.defaultState] ? cfg.defaultState : 'progress') : 'progress',
      createdAt: new Date().toISOString()
    };
    if (kind === 'check') {
      item.tag = String(cfg.defaultTag || '');
      item.tagWarn = false;
    }
    if (kind === 'note' && cfg.stampSub) item.sub = mdhNow() + ' 기록';
    if (!Array.isArray(section.items)) section.items = [];
    section.items.push(item);

    state.drafts[boardId + '|' + section.id] = '';
    markDirty(boardId);
    renderBoard();
    var nextInput = document.querySelector('[data-section="' + section.id + '"] .add-input');
    if (nextInput) nextInput.focus();
  }

  function deleteItem(boardId, sectionId, itemId) {
    var b = state.boards[boardId];
    if (!b || !b.data) return;
    var section = findSection(b.data, sectionId);
    if (!section || !Array.isArray(section.items)) return;
    var idx = -1;
    for (var i = 0; i < section.items.length; i += 1) {
      if (section.items[i].id === itemId) { idx = i; break; }
    }
    if (idx < 0) return;
    var removed = section.items.splice(idx, 1)[0];
    if (state.editing && state.editing.itemId === itemId) { state.editing = null; state.editDraft = null; }
    state.undo = { boardId: boardId, sectionId: sectionId, item: removed, index: idx };
    markDirty(boardId);
    renderBoard();
    showToast('항목을 삭제했어요.', '되돌리기', undoDelete, 7000);
  }

  function undoDelete() {
    var u = state.undo;
    state.undo = null;
    if (!u) return;
    var b = state.boards[u.boardId];
    if (!b || !b.data) return;
    var section = findSection(b.data, u.sectionId);
    if (!section) return;
    if (!Array.isArray(section.items)) section.items = [];
    var at = Math.min(u.index, section.items.length);
    section.items.splice(at, 0, u.item);
    if (state.active !== u.boardId) {
      state.active = u.boardId;
      $('search-input').value = state.search[state.active] || '';
    }
    commit(u.boardId);
    showToast('삭제를 되돌렸어요.');
  }

  function switchBoard(id) {
    if (BOARD_IDS.indexOf(id) < 0 || id === state.active) return;
    state.active = id;
    state.editing = null;
    state.editDraft = null;
    state.undo = null;
    hideToast();
    $('search-input').value = state.search[id] || '';
    renderBoard();
    window.scrollTo(0, 0);
  }

  // ───────────────────────────────────────────────────── 내보내기 · 가져오기
  function exportBoard() {
    var boardId = state.active;
    var b = state.boards[boardId];
    if (!b || !b.data) { showToast('내보낼 내용이 없어요.'); return; }
    var payload = {
      format: 'my-boards-web-export',
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      boardId: boardId,
      board: b.data
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'my-board-' + boardId + '-' + stampFile() + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    showToast('JSON 파일로 내보냈어요.');
  }

  function validateBoardDoc(doc) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return '보드 데이터 형식이 아니에요.';
    if (!Array.isArray(doc.sections)) return 'sections 배열이 없어 가져올 수 없어요.';
    for (var i = 0; i < doc.sections.length; i += 1) {
      var s = doc.sections[i];
      if (!s || typeof s !== 'object' || Array.isArray(s)) return '섹션 형식이 올바르지 않아요.';
      if (s.items !== undefined && !Array.isArray(s.items)) return '항목(items) 형식이 올바르지 않아요.';
    }
    return '';
  }

  function handleImportText(text) {
    var parsed;
    try { parsed = JSON.parse(text); } catch (err) { showToast('JSON 파일을 읽지 못했어요. 형식이 올바르지 않습니다.'); return; }
    var doc = parsed;
    var sourceId = null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.board && typeof parsed.board === 'object') {
      doc = parsed.board;
      if (typeof parsed.boardId === 'string') sourceId = parsed.boardId;
    }
    var problem = validateBoardDoc(doc);
    if (problem) { showToast(problem); return; }

    var target = state.active;
    var targetLabel = BOARD_LABELS[target];
    var message = '현재 ‘' + targetLabel + '’ 내용을 가져온 파일로 바꿉니다.';
    if (sourceId && sourceId !== target) {
      message = '가져온 파일은 ‘' + (BOARD_LABELS[sourceId] || sourceId) + '’ 데이터예요. 지금 보고 있는 ‘' + targetLabel + '’ 내용을 이 파일로 바꿀까요?';
    }
    openModal({
      title: 'JSON 가져오기',
      text: message,
      okLabel: '덮어쓰기',
      onOk: function () {
        var prev = state.boards[target];
        state.boards[target] = { data: normalizeBoard(doc), updatedAt: prev ? prev.updatedAt : null };
        state.editing = null;
        state.editDraft = null;
        commit(target);
        showToast('가져왔어요. 서버에 저장하는 중…');
      }
    });
  }

  function onImportFileChange(e) {
    var file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > IMPORT_MAX_BYTES) { showToast('파일이 너무 커요 (1MB 이하만 가져올 수 있어요).'); return; }
    var reader = new FileReader();
    reader.onload = function () { handleImportText(String(reader.result || '')); };
    reader.onerror = function () { showToast('파일을 읽지 못했어요.'); };
    reader.readAsText(file);
  }

  // ───────────────────────────────────────────────────────────── 로그아웃
  function openLogoutModal() {
    openModal({
      title: '로그아웃',
      text: '로그아웃하면 이 탭의 로그인 세션이 지워집니다.',
      check: { label: '이 기기에 저장된 로컬 백업(보드 내용)도 삭제', checked: true },
      okLabel: '로그아웃',
      onOk: function (checked) {
        if (checked) purgeBackups();
        doLogout('manual');
      }
    });
  }

  // ───────────────────────────────────────────────────── 이벤트 연결
  function bindEvents() {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
      tab.addEventListener('click', function () { switchBoard(tab.getAttribute('data-board')); });
    });

    $('search-input').addEventListener('input', function (e) {
      state.search[state.active] = e.target.value || '';
      renderBoard();
    });

    $('export-btn').addEventListener('click', exportBoard);
    $('import-btn').addEventListener('click', function () { $('import-file').click(); });
    $('import-file').addEventListener('change', onImportFileChange);

    $('logout-btn').addEventListener('click', openLogoutModal);
    $('theme-btn').addEventListener('click', cycleTheme);
    $('sync').addEventListener('click', retrySync);

    $('modal-ok').addEventListener('click', confirmModalOk);
    $('modal-cancel').addEventListener('click', confirmModalCancel);
    $('modal').addEventListener('click', function (e) {
      if (e.target === $('modal')) confirmModalCancel();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('modal').hidden) confirmModalCancel();
    });

    $('gate-retry').addEventListener('click', function () {
      $('gate-message').textContent = 'Google 계정으로 로그인해 주세요.';
      $('gate-retry').hidden = true;
      state.googleAttempts = 0;
      warmUpRelay();
      setupGoogle();
    });

    $('gate-purge').addEventListener('click', function () {
      purgeBackups();
      $('gate-expired').hidden = true;
      $('gate-message').textContent = '이 기기의 로컬 백업을 삭제했습니다. 로그인해 주세요.';
    });
  }

  // ─────────────────────────────────────────────────────────────── 시작
  function boot() {
    applyTheme();
    bindEvents();
    var session = readSession();
    if (session) {
      state.session = session;
      enterApp();
    } else {
      document.body.removeAttribute('data-board');
      showGate();
      $('gate-message').textContent = 'Google 계정으로 로그인해 주세요.';
      var leftover = hasBackups();
      $('gate-expired-text').textContent = leftover
        ? '이 기기의 브라우저 저장소에 로컬 백업이 남아 있습니다. 공용 기기라면 삭제하세요.'
        : '';
      $('gate-expired').hidden = !leftover;
      setupGoogle();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
