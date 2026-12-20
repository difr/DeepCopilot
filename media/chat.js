(function(){
  var vscode;
  try { vscode = acquireVsCodeApi(); } catch(e) { document.body.innerHTML += "<div style=\"color:red;padding:10px\">vscode API error: "+e.message+"</div>"; return; }
  var msgs = document.getElementById("main");
  var thk  = document.getElementById("thk");
  var inp  = document.getElementById("inp");
  var _inpPhDefault = inp ? (inp.placeholder || "") : "";
  var sbtn = document.getElementById("sbtn");
  var es   = document.getElementById("es");
  var settingsBtn = document.getElementById("ft-stg");
  var newSessionBtn = document.getElementById("newSessionBtn");
  var scopeWs = document.getElementById("scopeWs");
  var scopeAll = document.getElementById("scopeAll");
  var dlist  = document.getElementById("dlist");
  var dsearch = document.getElementById("dsearch");
  var cbt  = document.getElementById("cbt");
  var modelPicker = document.getElementById("modelPicker");
  var modelBtn   = document.getElementById("modelBtn");
  var modelDrop  = document.getElementById("modelDrop");
  var _modelOpen = false;
  // Provider/model catalogue is populated dynamically from the extension on
  // the 'providersInfo' message (sourced from src/providers/*.json). The empty
  // defaults keep early UI code paths safe before that message arrives.
  var PROVIDER_MODELS    = { deepseek: [], openai: [], anthropic: [], custom: [] };
  var PROVIDER_URLS      = { deepseek: 'https://api.deepseek.com', openai: '', anthropic: '', custom: '' };
  var PROVIDER_KEY_LINKS = { deepseek: null, openai: null, anthropic: null, custom: null };
  var PROVIDER_DISPLAY   = { deepseek: 'DeepSeek', openai: 'OpenAI', anthropic: 'Anthropic', custom: 'Custom' };
  var PROVIDER_ORDER     = ['deepseek', 'openai', 'anthropic', 'custom'];
  var MODELS = PROVIDER_MODELS.deepseek;
  var _currentProvider = 'deepseek';

  function applyProvidersInfo(list) {
    if (!Array.isArray(list) || !list.length) return;
    PROVIDER_MODELS    = {};
    PROVIDER_URLS      = {};
    PROVIDER_KEY_LINKS = {};
    PROVIDER_DISPLAY   = {};
    PROVIDER_ORDER     = [];
    for (var i = 0; i < list.length; i++) {
      var p  = list[i];
      var id = p && p.id;
      if (!id) continue;
      PROVIDER_ORDER.push(id);
      PROVIDER_DISPLAY[id]   = p.displayName || id;
      PROVIDER_URLS[id]      = p.baseUrl || '';
      PROVIDER_KEY_LINKS[id] = p.apiKeyUrl || null;
      PROVIDER_MODELS[id] = (p.models || []).map(function(m) {
        return { value: m.id, name: m.displayName || m.id };
      });
    }
    // Refresh the <select id="s-provider"> options.
    var sel = document.getElementById('s-provider');
    if (sel) {
      sel.innerHTML = '';
      for (var j = 0; j < PROVIDER_ORDER.length; j++) {
        var pid = PROVIDER_ORDER[j];
        var opt = document.createElement('option');
        opt.value = pid;
        opt.textContent = PROVIDER_DISPLAY[pid] || pid;
        sel.appendChild(opt);
      }
    }
    // Re-apply current provider so MODELS / picker reflect the freshly loaded list.
    switchToProvider(_currentProvider);
  }

  function switchToProvider(provider) {
    _currentProvider = provider || 'deepseek';
    MODELS = PROVIDER_MODELS[_currentProvider] || [];
    var curModel = getSelectedModel();
    var modelBelongs = MODELS.some(function(m) { return m.value === curModel; });
    if (!modelBelongs) {
      var firstModel = MODELS.length ? MODELS[0].value : curModel;
      setModelUI(firstModel);
      if (MODELS.length) vscode.postMessage({ type: 'setModel', model: firstModel });
    }
  }

  function setModelUI(model) {
    var md = MODELS.find(function(x) { return x.value === model; });
    var displayName = md ? md.name : (model || (MODELS[0] && MODELS[0].name) || 'model');
    var effectiveVal = md ? md.value : (model || (MODELS[0] && MODELS[0].value) || '');
    if (modelPicker) modelPicker.dataset.model = effectiveVal;
    if (modelBtn) {
      modelBtn.textContent = '';
      var tn = document.createTextNode('⚡ ' + displayName + ' ');
      var chev = document.createElement('span');
      chev.className = 'mode-chev';
      chev.textContent = '\u25BE';
      modelBtn.appendChild(tn);
      modelBtn.appendChild(chev);
    }
    if (modelDrop) {
      var opts = modelDrop.querySelectorAll('.mo');
      for (var i = 0; i < opts.length; i++) opts[i].classList.toggle('sel', opts[i].dataset.model === effectiveVal);
    }
  }
  function getSelectedModel() {
    return modelPicker ? (modelPicker.dataset.model || (MODELS[0] && MODELS[0].value) || '') : '';
  }
  function openModelDrop() {
    if (!modelDrop || _modelOpen) return;
    var cur = getSelectedModel();
    if (!MODELS.length) {
      var placeholder = _currentProvider === 'ollama' ? 'llama3.2' : 'your-model-name';
      var label = _currentProvider === 'ollama' ? 'Ollama model name' : 'Custom model name';
      modelDrop.innerHTML = "<div class='mode-drop-hd'>" + label + "</div>" +
        "<div class='mo-custom-wrap'>" +
          "<input class='mo-custom-input' type='text' placeholder='" + placeholder + "' value='" + escHtml(cur) + "'/>" +
          "<button class='mo-custom-ok'>OK</button>" +
        "</div>";
      modelDrop.style.display = 'block';
      _modelOpen = true;
      var inp2 = modelDrop.querySelector('.mo-custom-input');
      var okBtn2 = modelDrop.querySelector('.mo-custom-ok');
      if (inp2) setTimeout(function() { inp2.focus(); }, 0);
      okBtn2 && okBtn2.addEventListener('click', function() {
        var v = inp2 ? inp2.value.trim() : '';
        if (v) { setModelUI(v); vscode.postMessage({ type: 'setModel', model: v }); }
        closeModelDrop();
      });
      inp2 && inp2.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') { e.preventDefault(); okBtn2 && okBtn2.click(); }
        if (e.key === 'Escape') { e.preventDefault(); closeModelDrop(); }
      });
      return;
    }
    var h = "<div class='mode-drop-hd'>Switch model</div>";
    for (var i = 0; i < MODELS.length; i++) {
      var md = MODELS[i];
      h += "<div class='mo" + (md.value === cur ? ' sel' : '') + "' data-model='" + md.value + "'>" +
           "<span class='mo-body'><span class='mo-name'>" + md.name + "</span></span>" +
           "<span class='mo-chk'>✓</span></div>";
    }
    modelDrop.innerHTML = h;
    modelDrop.style.display = 'block';
    _modelOpen = true;
  }
  function closeModelDrop() {
    if (!modelDrop || !_modelOpen) return;
    modelDrop.style.display = "none";
    _modelOpen = false;
  }
  /* ── Interaction Mode toggle (Agent ↔ Plan) ── */
  var iModePicker = document.getElementById("iModePicker");
  var iModeBtn    = document.getElementById("iModeBtn");
  var _curIMode   = "agent"; // tracks current interaction mode for ft-mode display
  var INTERACTION_MODES = [
    { value: "agent", icon: "tools",       name: "Agent", desc: "Autonomously calls tools to complete tasks (file read/write, shell, search, etc.)" },
    { value: "plan",  icon: "list-ordered", name: "Plan",  desc: "Explores codebase, generates reviewable plans, no write operations" },
  ];
  function setIModeUI(mode){
    var md = INTERACTION_MODES.find(function(x){ return x.value === mode; }) || INTERACTION_MODES[0];
    _curIMode = md.value;
    if (iModePicker) iModePicker.dataset.im = mode;
    if (iModeBtn) iModeBtn.innerHTML = "<i class='codicon codicon-" + md.icon + "'></i> " + md.name + " <span class='mode-chev'>\u25BE</span>";
  }

  /* ── Approval Mode picker (Manual / Auto-Edit / Autopilot / Read-Only) ── */
  var modePicker = document.getElementById("modePicker");
  var modeBtn    = document.getElementById("modeBtn");
  var modeDrop   = document.getElementById("modeDrop");
  var _modeOpen  = false;
  var MODES = [
    { value: "manual",    icon: "shield",  name: "Manual",    desc: "Confirm every action before execution, full control" },
    { value: "auto-edit", icon: "edit",    name: "Auto-Edit", desc: "File edits auto-executed, shell commands require confirmation" },
    { value: "autopilot", icon: "rocket",  name: "Autopilot", desc: "Fully automatic, no manual confirmation required (high risk)" },
    { value: "readonly",  icon: "eye",     name: "Read-Only", desc: "Read and analyze only, no write operations" },
  ];
  function setModeUI(mode){
    var md = MODES.find(function(x){ return x.value === mode; }) || MODES[0];
    if (modePicker) modePicker.dataset.m = mode;
    if (modeBtn) modeBtn.innerHTML = "<i class='codicon codicon-" + md.icon + "'></i> " + md.name + " <span class='mode-chev'>\u25BE</span>";
    if (modeDrop){ var opts = modeDrop.querySelectorAll(".mo"); for (var i=0;i<opts.length;i++) opts[i].classList.toggle("sel", opts[i].dataset.mode === mode); }
  }

  /* ── Fast thinking: keep reasoning sections folded while a turn runs ──────
     A long think-aloud is folded AND its text is kept out of the DOM until the
     user opens it: writing every delta into a <pre> is what makes the section
     feel slow, not the model. */
  var fastThinkingBtn = document.getElementById("fastThinkingBtn");
  var _fastThinking   = false;
  var notifyBtn      = document.getElementById("notifyBtn");
  var _notifyTurnEnd = true;
  // Reasoning text that is not in the DOM yet. Its emptiness is the whole state:
  // a non-empty buffer IS text waiting to be flushed (see thinkingDelta and the
  // chip's expand handler), so no separate flag is needed.
  var _thkBuf         = '';

  /* Fold an active thinking chip: display and chevron only, text stays buffered. */
  function collapseThk(head, body){
    if (!body) return;
    body.style.display = "none";
    if (head){
      head.style.display = "inline-block";
      var chev = head.querySelector(".th-chev");
      if (chev) chev.textContent = "\u25b8";
    }
  }

  function setNotifyUI(on){
    _notifyTurnEnd = !!on;
    if (notifyBtn){
      notifyBtn.classList.toggle("active", _notifyTurnEnd);
      var nic = notifyBtn.querySelector("i.codicon");
      if (nic) nic.className = "codicon " + (_notifyTurnEnd ? "codicon-bell" : "codicon-bell-slash");
      notifyBtn.title = _notifyTurnEnd
        ? "Desktop notifications: on — toasts when the window is minimised, a sound whenever a turn ends unfocused"
        : "Desktop notifications: off";
    }
  }

  function setFastThinkingUI(on){
    _fastThinking = !!on;
    if (fastThinkingBtn){
      fastThinkingBtn.classList.toggle("active", _fastThinking);
      fastThinkingBtn.title = _fastThinking
        ? "Fast thinking: on — reasoning sections stay folded"
        : "Fast thinking: off — reasoning streams expanded";
    }
    /* Turning it on mid-turn folds whatever is streaming right now. */
    if (_fastThinking && curThk) collapseThk(curThkHead, curThk);
  }
  function openModeDrop(){
    if (!modeDrop || _modeOpen) return;
    var cur = modePicker ? (modePicker.dataset.m || "manual") : "manual";
    var h = "<div class='mode-drop-hd'>Approval mode</div>";
    for (var i=0;i<MODES.length;i++){
      var md = MODES[i];
      h += "<div class='mo" + (md.value === cur ? " sel" : "") + "' data-mode='" + md.value + "'>" +
           "<span class='mo-icon'><i class='codicon codicon-" + md.icon + "'></i></span>" +
           "<span class='mo-body'><span class='mo-name'>" + md.name + "</span><span class='mo-desc'>" + md.desc + "</span></span>" +
           "<span class='mo-chk'>✓</span></div>";
    }
    modeDrop.innerHTML = h;
    modeDrop.style.display = "block";
    _modeOpen = true;
  }
  function closeModeDrop(){
    if (!modeDrop || !_modeOpen) return;
    modeDrop.style.display = "none";
    _modeOpen = false;
  }
  var sb   = document.getElementById("sb");
  var dot  = null; // dot indicator removed
  // Issue #142 P3-3: footer model-text removed; replaced by #ft-ctx ring.
  var ftCtxBtn  = document.getElementById("ft-ctx");
  var ftCtxRing = document.getElementById("ft-ctx-ring");
  var ftCtxPct  = document.getElementById("ft-ctx-pct");
  var _lastCtx  = { pct: 0, window: 0, tokens: 0, source: 'fact', detail: null };
  var _ctxPop   = null;
  /* `source` arrives from the extension as 'fact' (the prompt size the provider
     reported for the last call) or 'estimate' (the char heuristic, available
     only before any call has completed — it runs roughly 2x low). Estimates get
     a tilde so an approximate number is never read as a real one. */
  function updateCtxRing(window, tokens, source, detail) {
    const pct = window ? Math.round(100 * (tokens||0) / window) : 0;
    _lastCtx = { pct, window: window||0, tokens: tokens||0,
      source: source === 'estimate' ? 'estimate' : 'fact',
      detail: detail || _lastCtx.detail || null,
    };
    if (!ftCtxRing || !ftCtxPct) return;
    const p = Math.max(0, Math.min(100, pct));
    // circumference ≈ 2πr = 2*π*8 ≈ 50.265
    const C = 50.265;
    ftCtxRing.setAttribute('stroke-dashoffset', String(C * (1 - p/100)));
    ftCtxRing.setAttribute('stroke', p > 85 ? '#e57373' : (p > 65 ? '#ffb74d' : '#66bb6a'));
    ftCtxPct.textContent = pct + '%';
    if (ftCtxBtn) {
      const tilde = _lastCtx.source === 'estimate' ? '~' : '';
      const note  = _lastCtx.source === 'estimate' ? ' (estimate)' : '';
      ftCtxBtn.title = 'Context ' + pct + '% = ' + tilde + Math.round(_lastCtx.tokens/1000) + 'K / ' + Math.round(_lastCtx.window/1000) + 'K' + note + ' — click for details';
    }
  }
  function closeCtxPop(){ if (_ctxPop) { _ctxPop.remove(); _ctxPop = null; document.removeEventListener('mousedown', _ctxPopOutside, true); } }
  function _ctxPopOutside(e){ if (_ctxPop && !_ctxPop.contains(e.target) && e.target !== ftCtxBtn && !ftCtxBtn.contains(e.target)) closeCtxPop(); }
  /* Popup body. Rebuilt rather than patched when a late ctxUsage arrives: the
     total and the breakdown always change together, and the breakdown exists
     only once the extension has computed it (the pull below or /context). */
  function _ctxPopBodyHtml(){
    const pct   = _lastCtx.pct;
    const wn    = Math.round(_lastCtx.window/1000);
    const tk    = Math.round(_lastCtx.tokens/1000);
    const tilde = _lastCtx.source === 'estimate' ? '~' : '';
    const d     = _lastCtx.detail;
    let rows = '';
    if (d){
      function row(label, value){ return '<div class="ft-ctx-pop-row"><span>' + label + '</span><b>' + value + '</b></div>'; }
      rows += row('Last prompt', d.factTok > 0 ? Math.round(d.factTok/1000) + 'K' : 'n/a');
      rows += row('System prompt', '~' + Math.round((d.syspTok||0)/1000) + 'K');
      rows += row('Messages', (d.msgsLen||0) + ' = ~' + Math.round((d.msgsTok||0)/1000) + 'K');
    }
    return '<div class="ft-ctx-pop-h">Context usage</div>' +
      '<div class="ft-ctx-pop-row"><span>Used</span><b>' + tilde + tk + 'K / ' + wn + 'K = ' + pct + '%</b></div>' +
      rows +
      (d ? '<div class="ft-ctx-pop-tip"><div>' + (Math.abs(d.estScale - 1) > 0.05
            ? 'Tilde marks estimates, priced in provider units with the ×' + (Math.round(d.estScale * 10) / 10) + ' factor measured on the last reported prompt.'
            : 'Tokens with a tilde are the char estimates that run low on dense code.') + '</div></div>' : '') +
      '<div class="ft-ctx-pop-tip">' +
        '<div><code>/context</code> — refresh this breakdown</div>' +
        '<div><code>/compact [focus]</code> — summarise history</div>' +
        '<div><code>/fork [title]</code> — branch this session</div>' +
      '</div>';
  }
  /* Refresh the open popup after a late ctxUsage response arrives — from the
     pull below, from /context, or from a running agent loop. */
  function _updateCtxPop(){
    if (!_ctxPop) return;
    _ctxPop.innerHTML = _ctxPopBodyHtml();
  }
  function openCtxPop(){
    if (_ctxPop) { closeCtxPop(); return; }
    // Issue #142 P3-3: always pull fresh numbers. The breakdown is computed
    // extension-side and lives there — between turns the webview may hold the
    // value from the previous run, or none at all after a window reload.
    vscode.postMessage({ type: 'getCtxUsage' });
    var pop = document.createElement('div');
    pop.className = 'ft-ctx-pop';
    pop.innerHTML = _ctxPopBodyHtml();
    document.body.appendChild(pop);
    _ctxPop = pop;
    // position above the button
    var r = ftCtxBtn.getBoundingClientRect();
    pop.style.left = Math.max(8, r.left) + 'px';
    pop.style.bottom = (window.innerHeight - r.top + 6) + 'px';
    setTimeout(function(){ document.addEventListener('mousedown', _ctxPopOutside, true); }, 0);
  }
  if (ftCtxBtn) ftCtxBtn.addEventListener('click', function(e){ e.stopPropagation(); openCtxPop(); });
  var ftTokens = document.getElementById("ft-tokens");
  var ftHours = document.getElementById("ft-hours");
  var ftHoursRing = document.getElementById("ft-hours-ring"); // grey: time spent
  var ftHoursBgPeak = document.getElementById("ft-hours-bg-peak-ring");
  var ftHoursBgOffPeak = document.getElementById("ft-hours-bg-off-peak-ring");
  var todoPop = document.getElementById("todo-pop");
  var todoPopList = document.getElementById("todo-pop-list");
  var todoPopCnt = document.getElementById("todo-pop-cnt");
  var busy = false;
  var cur = null, curText = "", curThk = null, curThkHead = null, curBubble = null;
  // Use real Map instances so that tool ids coming from extension messages
  // (e.g. `__proto__`, `constructor`) can never become a property write on a
  // plain object — eliminates the prototype-pollution / remote-property-
  // injection sink that CodeQL flags on `toolMap[id] = ...`.
  var toolMap = new Map();
  var _userMsgCount = 0; // tracks index of each .msgU for editUserMessage
  var _editPendingIdx = -1; // index of msgU being edited, set before postMessage
  var sess = { tokens:0, completion:0, cost:0, cacheHit:0, promptTotal:0, turns:0 };
  var sessions = [], activeSessionId = null, currentWs = "";
  var showAllSessions = false, SESSION_LIMIT = 10;
  var dpCollapsed = false, dpState = null;
  var dpPos = null;
  var dpSeenBrief = 0;   // `at` of the last brief that forced the panel open

  /* Keeps the card reachable: a stored position survives a window resize only after this. */
  function topLimit(){
    // The top bar floats above the card, so a drag must stop below it or the header is gone.
    var tb = document.getElementById("topbar");
    var bottom = tb ? tb.getBoundingClientRect().bottom : 0;
    return Math.max(0, Math.round(bottom) + 4);
  }

  function clampDp(left, top){
    var w = 320, h = 96;
    var el = document.getElementById("discussion-panel");
    if (el){
      var r = el.getBoundingClientRect();
      if (r.width) w = r.width;
      if (r.height) h = r.height;
    }
    var maxL = Math.max(0, window.innerWidth  - Math.min(w, window.innerWidth));
    var maxT = Math.max(0, window.innerHeight - Math.min(h, window.innerHeight));
    var minT = topLimit();
    return {
      left: Math.max(0, Math.min(maxL, left)),
      top:  Math.max(minT, Math.min(Math.max(minT, maxT), top)),
    };
  }

  try {
    var _dpSaved = JSON.parse(localStorage.getItem("deepcopilot.dpPos") || "null");
    if (_dpSaved && typeof _dpSaved.left === "number" && typeof _dpSaved.top === "number") {
      // The size is a preference too: dropping it here made a resized card come back at its
      // default size after every reload.
      dpPos = { left: _dpSaved.left, top: _dpSaved.top };
      if (typeof _dpSaved.w === "number") dpPos.w = _dpSaved.w;
      if (typeof _dpSaved.h === "number") dpPos.h = _dpSaved.h;
    }
  } catch (e) { dpPos = null; }

  window.addEventListener("resize", function(){
    if (!dpPos) return;
    var el = document.getElementById("discussion-panel");
    if (!el) return;
    // Display only: a narrow window must not rewrite the position the user picked.
    var p = clampDp(dpPos.left, dpPos.top);
    el.style.left = p.left + "px";
    el.style.top = p.top + "px";
    el.style.right = "auto";
    el.style.bottom = "auto";
    if (dpPos.w) el.style.width  = Math.max(240, Math.min(dpPos.w, window.innerWidth  - p.left)) + "px";
    // A collapsed card owns no stored height: re-applying it here left an empty box behind the
    // header and pinned the buttons to its bottom edge.
    if (dpPos.h && !dpCollapsed) el.style.height = Math.max(140,  Math.min(dpPos.h, window.innerHeight - p.top))  + "px";
    else el.style.height = "";
  });
  /* Smart scroll: only auto-stick to bottom when user is at/near bottom; otherwise leave alone. */
  var stick = true;
  var jumpBtn = document.createElement("button");
  jumpBtn.className = "jumpbtn"; jumpBtn.textContent = "↓ Latest";
  jumpBtn.addEventListener("click", function(){ stick = true; msgs.scrollTop = msgs.scrollHeight; jumpBtn.classList.remove("show"); });
  msgs.appendChild(jumpBtn);
  msgs.addEventListener("scroll", function(){
    var nearBottom = (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight) < 120;
    stick = nearBottom;
    jumpBtn.classList.toggle("show", !nearBottom);
  }, { passive: true });
  /* Disable autoscroll on user wheel/touch scroll up. */
  msgs.addEventListener("wheel", function(e){ if (e.deltaY < 0) stick = false; }, { passive: true });
  /* Issue #143: while replaying buffered events on session switch-back,
     suppress per-event RAF scroll-to-bottom; the replayEnd handler scrolls
     exactly once at the end. Without this flag every replyDelta /
     toolArgsDelta in the burst queues its own RAF, causing scrollbar
     jitter and visible flashing. */
  var _replaying = false;
  function ascroll(){
    if (_replaying) return;
    if (stick) requestAnimationFrame(function(){ msgs.scrollTop = msgs.scrollHeight; });
    else jumpBtn.classList.add("show");
  }

  /* ── Session drawer ── */
  var sbSessionsBtn   = document.getElementById('sb-sessions-btn');
  var sbNewBtn        = document.getElementById('sb-new-btn');
  var sessionBackdrop = document.getElementById('session-backdrop');
  var rightPanel      = document.getElementById('right');
  var _drawerPrevFocus = null;

  function openSessionDrawer() {
    if (rightPanel) rightPanel.classList.add('drawer-open');
    if (sessionBackdrop) sessionBackdrop.classList.add('open');
    document.body.classList.add('drawer-open');
    if (sbSessionsBtn) sbSessionsBtn.setAttribute('aria-expanded', 'true');
    try { _drawerPrevFocus = document.activeElement; } catch(e){ _drawerPrevFocus = null; }
    if (rightPanel) {
      var focusTarget = rightPanel.querySelector('input, textarea, select, button, [tabindex]:not([tabindex="-1"]), a[href]');
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus(); } catch(e){}
      }
    }
  }
  function closeSessionDrawer() {
    if (rightPanel) rightPanel.classList.remove('drawer-open');
    if (sessionBackdrop) sessionBackdrop.classList.remove('open');
    document.body.classList.remove('drawer-open');
    if (sbSessionsBtn) sbSessionsBtn.setAttribute('aria-expanded', 'false');
    if (_drawerPrevFocus && typeof _drawerPrevFocus.focus === 'function') {
      try { _drawerPrevFocus.focus(); } catch(e){}
    }
    _drawerPrevFocus = null;
  }
  if (sbSessionsBtn) sbSessionsBtn.addEventListener('click', function() {
    rightPanel && rightPanel.classList.contains('drawer-open') ? closeSessionDrawer() : openSessionDrawer();
  });
  if (sbNewBtn) sbNewBtn.addEventListener('click', function() { newSession(); });
  if (sessionBackdrop) sessionBackdrop.addEventListener('click', closeSessionDrawer);
  if (rightPanel) rightPanel.addEventListener('click', function(e) {
    var target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    var si = target.closest('.si');
    if (!si || !si.dataset.id) return;
    if (target.closest('.si-rename-inp, input, textarea, select, button, a, label, [contenteditable="true"], [contenteditable=""], [contenteditable]')) return;
    closeSessionDrawer();
  });
  /* Close drawer on Escape for keyboard accessibility */
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && rightPanel && rightPanel.classList.contains('drawer-open')) {
      closeSessionDrawer();
    }
  });
  /* Todo popup close button */
  var todoPopCloseBtn = document.getElementById("todo-pop-close");
  if (todoPopCloseBtn) todoPopCloseBtn.addEventListener("click", function(){
    if (todoPop) todoPop.style.display = "none";
  });
  /* Todo popup header: click to collapse/expand */
  var todoPopHd = document.getElementById("todo-pop-hd");
  if (todoPopHd) todoPopHd.addEventListener("click", function(e){
    if (e.target.closest("#todo-pop-close")) return;
    if (todoPop) todoPop.classList.toggle("collapsed");
  });
  /* Scope buttons: filter sessions by current workspace or all */
  var scopeMode = "ws"; /* "ws" | "all" */
  function setScope(m){ scopeMode = m; scopeWs.classList.toggle("on", m==="ws"); scopeAll.classList.toggle("on", m==="all"); renderSessions(); }
  scopeWs.addEventListener("click", function(){ setScope("ws"); });
  scopeAll.addEventListener("click", function(){ setScope("all"); });
  function newSession(){ vscode.postMessage({type:"sessionNew"}); resetChat(); }
  newSessionBtn.addEventListener("click", newSession);
  /* Panel headers: click to collapse */
  document.querySelectorAll(".pnl .ph").forEach(function(ph){
    ph.addEventListener("click", function(){
      var pn = ph.parentElement;
      var open = pn.dataset.open === "1";
      pn.dataset.open = open ? "0" : "1";
      var ch = ph.querySelector(".pchev"); if (ch) ch.textContent = open ? "▸" : "▾";
      var pb = pn.querySelector(".pb"); if (pb) pb.style.display = open ? "none" : "";
    });
  });

  function escHtml(s){
    return String(s).split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;").split("\"").join("&quot;");
  }
  function escapeHtml(s){
    return String(s||"").replace(/[&<>"\']/g, function(c){ return ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","\'":"&#39;"})[c]; });
  }

  /* Recognised file extensions for click-to-open links.
     Includes code, data, images, docs, archives, notebooks, scientific formats. */
  var FILE_EXT_RE = "(?:ts|tsx|js|jsx|mjs|cjs|rs|py|pyi|ipynb|go|java|kt|kts|c|cc|cpp|cxx|h|hpp|hxx|m|mm|cs|fs|rb|swift|php|lua|vue|svelte|dart|scala|sh|bash|zsh|ps1|psm1|bat|cmd|sql|md|markdown|rst|tex|bib|json|json5|jsonc|toml|yaml|yml|ini|cfg|conf|env|xml|html|htm|css|scss|sass|less|csv|tsv|tab|dat|log|txt|out|err|parquet|arrow|feather|hdf5|h5|nc|mat|npy|npz|pkl|pickle|pt|pth|onnx|safetensors|ckpt|bin|gguf|wav|mp3|mp4|mov|avi|webm|png|jpg|jpeg|gif|bmp|tiff|tif|svg|webp|ico|pdf|ps|eps|dvi|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp|rtf|zip|tar|gz|tgz|bz2|xz|7z|rar|inp|odb|cae|fil|msg|sta|prt|asm|step|stp|iges|igs|stl|obj|fbx|gltf|glb)";
  var FILE_LINK_PATH_RE = "[\\w./\\\\\\-]+\\." + FILE_EXT_RE;

  function makeFileLink(p, line, col){
    var disp = p + (line ? ":" + line : "") + (col ? ":" + col : "");
    return "<a class=\"flink\" data-path=\"" + escHtml(p) + "\" data-line=\"" + (line || "") + "\">" + escHtml(disp) + "</a>";
  }

  /* The block table of the render pass in flight. renderMd fills it, renderInline reads it when
     it turns a parked block back into its <pre>. */
  var _mdCodes = null;

  function renderInline(t){
    /* A code block parked by renderMd is rebuilt here, before any escaping: a placeholder
       must not travel through the escape-and-sanitise path, it becomes opaque HTML instead. */
    var blockStash = [];
    t = String(t||"").replace(/\uE000CB(\d+)\uE000/g, function(tok, i){
      var c = _mdCodes && _mdCodes[+i];
      if (!c) return tok;
      blockStash.push(buildCodeBlock(c));
      return "\uE000K" + (blockStash.length - 1) + "\uE000";
    });
    /* Step 0: extract backtick-wrapped text FIRST so $ inside backticks
       never crosses backtick boundaries and triggers false math matches. */
    var codeStash = [];
    var inlineFileRe = new RegExp("^(" + FILE_LINK_PATH_RE + ")(?::(\\d+)(?::(\\d+))?)?$");
    t = String(t||"").replace(/``([\s\S]*)``/g, function(_, code){
      var esc = escHtml(code);
      var fm = esc.match(inlineFileRe);
      codeStash.push(fm ? makeFileLink(fm[1], fm[2], fm[3]) : "<code class=\"ic\">" + esc + "</code>");
      return "\uE000C" + (codeStash.length - 1) + "\uE000";
    });
    t = t.replace(/`([^`\n]+)`/g, function(_, code){
      var esc = escHtml(code);
      var fm = esc.match(inlineFileRe);
      codeStash.push(fm ? makeFileLink(fm[1], fm[2], fm[3]) : "<code class=\"ic\">" + esc + "</code>");
      return "\uE000C" + (codeStash.length - 1) + "\uE000";
    });

    /* Step 1: park inline $...$ BEFORE escHtml so raw TeX is never
       HTML-entity-encoded (critical: > in math becomes &gt;). */
    var mathStash = [];
    t = String(t||"").replace(/(?<![\$\w])\$(?!\s)(?!\{)([^\$\n]{1,200})(?<!\s)\$(?![\$\w\{])/g, function(_, tex){
      mathStash.push(tex);
      return "\u0002M" + (mathStash.length - 1) + "\u0002";
    });

    /* Step 2: escHtml + bare file links + bold */
    var x = escHtml(t);
    var stash = [];
    function park(html){ stash.push(html); return "\u0001FL" + (stash.length - 1) + "\u0001"; }
    var bareFileRe = new RegExp("(^|[\\s(\\[\\\"'`>|])(" + FILE_LINK_PATH_RE + ")(?::(\\d+)(?::(\\d+))?)?(?=[\\s,);:.!?\\]\\\"'`<|]|$)", "g");
    x = x.replace(bareFileRe, function(_, pre, p, line, col){
      return pre + park(makeFileLink(p, line, col));
    });

    /* Step 3: bold */
    x = x.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

    /* Step 4: restore math + code spans + file links */
    x = x.replace(/\u0002M(\d+)\u0002/g, function(_, i){
      return renderMathSafe(mathStash[+i], false);
    });
    x = x.replace(/\uE000C(\d+)\uE000/g, function(_, i){
      return codeStash[+i];
    });
    x = x.replace(/\uE000K(\d+)\uE000/g, function(_, i){
      return blockStash[+i];
    });
    x = x.replace(/\u0001FL(\d+)\u0001/g, function(_, i){ return stash[+i]; });
    return x;
  }

  /* ─── #4 Phase 2: terminal-style block for shell langs ──────────── */
  var SHELL_LANGS = { bash:1, sh:1, zsh:1, shell:1, console:1, terminal:1, powershell:1, ps1:1, ps:1, pwsh:1, cmd:1, bat:1, batch:1, dos:1 };
  function isShellLang(L){ return !!SHELL_LANGS[String(L||"").toLowerCase()]; }
  function shellPrompt(L){
    L = String(L||"").toLowerCase();
    if (L === "powershell" || L === "ps1" || L === "ps" || L === "pwsh") return "PS&gt;";
    if (L === "cmd" || L === "bat" || L === "batch" || L === "dos") return "&gt;";
    return "$";
  }

  /* ─── #5 Phase 3: lightweight syntax highlighter ────────────────── */
  /* Each spec is a single regex with N alternation groups; classes[i] names group i+1. */
  var HL_ALIAS = { js:"js", javascript:"js", jsx:"js", ts:"js", tsx:"js", typescript:"js",
                   py:"py", python:"py",
                   json:"json", json5:"json",
                   css:"css", scss:"css", less:"css",
                   html:"html", xml:"html", svg:"html",
                   rs:"rs", rust:"rs",
                   go:"go", golang:"go",
                   c:"c", cpp:"c", "c++":"c", h:"c", hpp:"c", cc:"c",
                   java:"c", kotlin:"c", swift:"c",
                   md:"md", markdown:"md", yaml:"yaml", yml:"yaml", toml:"toml" };
  var HL_SPEC = {
    js: {
      re: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?!`)(?:[^`\\]|\\.)*`)|\b(const|let|var|function|class|extends|new|return|if|else|for|while|do|switch|case|break|continue|throw|try|catch|finally|async|await|yield|of|in|typeof|instanceof|delete|void|this|super|import|export|from|as|default|null|undefined|true|false|interface|type|enum)\b|\b(\d+(?:\.\d+)?)\b|([A-Za-z_$][\w$]*)(?=\s*\()/g,
      classes: ["c", "s", "k", "n", "f"],
    },
    py: {
      re: /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(def|class|return|if|elif|else|for|while|try|except|finally|raise|with|as|import|from|pass|break|continue|lambda|yield|async|await|in|not|and|or|is|None|True|False|self|cls|global|nonlocal)\b|\b(\d+(?:\.\d+)?)\b|@([A-Za-z_]\w*)/g,
      classes: ["c", "s", "k", "n", "deco"],
    },
    json: {
      re: /("(?:[^"\\]|\\.)*")(?=\s*:)|("(?:[^"\\]|\\.)*")|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g,
      classes: ["key", "s", "k", "n"],
    },
    css: {
      re: /(\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(@[\w-]+|--[\w-]+|\$[\w-]+)|([#.][\w-]+)|\b([\w-]+)(?=\s*:)|\b(\d+(?:\.\d+)?)(px|em|rem|%|vh|vw|s|ms|deg|fr)?\b|(#[0-9a-fA-F]{3,8})/g,
      classes: ["c", "s", "k", "f", "n", "num", "unit", "hex"],
    },
    rs: {
      re: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(fn|let|mut|const|static|if|else|match|for|while|loop|break|continue|return|struct|enum|trait|impl|pub|use|mod|crate|self|Self|super|as|where|move|ref|in|true|false|async|await|dyn|unsafe|extern|type)\b|\b(\d+(?:\.\d+)?)\b/g,
      classes: ["c", "s", "k", "n"],
    },
    go: {
      re: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`)|\b(func|var|const|type|struct|interface|map|chan|package|import|return|if|else|for|range|switch|case|default|break|continue|defer|go|select|fallthrough|true|false|nil|iota)\b|\b(\d+(?:\.\d+)?)\b/g,
      classes: ["c", "s", "k", "n"],
    },
    c: {
      re: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(int|long|short|char|float|double|void|bool|signed|unsigned|const|static|extern|register|volatile|inline|struct|union|enum|typedef|sizeof|return|if|else|for|while|do|switch|case|default|break|continue|goto|public|private|protected|class|virtual|template|namespace|using|new|delete|this|true|false|null|nullptr)\b|\b(\d+(?:\.\d+)?)\b|(#\s*\w+)/g,
      classes: ["c", "s", "k", "n", "deco"],
    },
    yaml: {
      re: /(#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|^(\s*[\w.-]+)(?=\s*:)|\b(true|false|null|yes|no)\b|\b(\d+(?:\.\d+)?)\b/gm,
      classes: ["c", "s", "key", "k", "n"],
    },
    toml: {
      re: /(#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(\[[^\]\n]+\])|^(\s*[\w.-]+)(?=\s*=)|\b(true|false)\b|\b(\d+(?:\.\d+)?)\b/gm,
      classes: ["c", "s", "f", "key", "k", "n"],
    },
    md: {
      re: /^(#{1,6}\s[^\n]*)|^(\s*[-*+]\s)|(`[^`\n]+`)|(\*\*[^*\n]+\*\*|\*[^*\n]+\*|_[^_\n]+_)/gm,
      classes: ["k", "f", "s", "n"],
    },
  };
  function hl(raw, lang){
    var L = HL_ALIAS[String(lang||"").toLowerCase()];
    var spec = L && HL_SPEC[L];
    if (!spec) return escHtml(raw);
    var out = "", i = 0, m;
    spec.re.lastIndex = 0;
    while ((m = spec.re.exec(raw)) !== null){
      if (m.index > i) out += escHtml(raw.slice(i, m.index));
      var picked = false;
      for (var k = 1; k < m.length; k++){
        if (m[k] !== undefined){
          out += "<span class=\"hk-" + spec.classes[k-1] + "\">" + escHtml(m[k]) + "</span>";
          picked = true;
          break;
        }
      }
      if (!picked) out += escHtml(m[0]);
      i = m.index + m[0].length;
      if (m[0].length === 0) spec.re.lastIndex++;  // safety
    }
    out += escHtml(raw.slice(i));
    return out;
  }

  function buildCodeBlock(c){
    var b64 = encodeURIComponent(c.raw);
    var rawLines = c.raw.split(/\r?\n/);
    var FOLD_THRESHOLD = 24, FOLD_KEEP = 16;
    var foldable = rawLines.length > FOLD_THRESHOLD;

    if (isShellLang(c.L)){
      var prompt = shellPrompt(c.L);
      var body = "";
      for (var i = 0; i < rawLines.length; i++){
        var lnRaw = rawLines[i];
        var prev = i > 0 ? rawLines[i-1] : "";
        var continued = i > 0 && /\\\s*$/.test(prev);
        var blank = lnRaw.trim() === "";
        if (blank){ body += "\n"; continue; }
        if (continued){ body += "  " + escHtml(lnRaw) + "\n"; }
        else { body += "<span class=\"tprom\">" + prompt + "</span> " + escHtml(lnRaw) + "\n"; }
      }
      return "<pre class=\"cb tb" + (foldable ? " foldable" : "") + "\" data-code=\"" + b64 + "\" data-lang=\"" + escHtml(c.L) + "\" data-lines=\"" + rawLines.length + "\" data-keep=\"" + FOLD_KEEP + "\">" +
        "<div class=\"cb-h\">" +
          "<span class=\"lang\">▶ " + escHtml(c.L) + "</span>" +
          "<button class=\"cb-run\" title=\"Run in terminal\">▶ Run</button>" +
          "<button class=\"cb-term\" title=\"Insert into terminal\">→ Insert</button>" +
          "<button class=\"cb-copy\">⿻ Copy</button>" +
        "</div>" +
        "<code>" + body + "</code>" +
        (foldable ? "<button class=\"cb-fold\">… Expand all " + rawLines.length + " lines</button>" : "") +
      "</pre>";
    }
    var highlighted = hl(c.raw, c.L);
    return "<pre class=\"cb" + (foldable ? " foldable" : "") + "\" data-code=\"" + b64 + "\" data-lang=\"" + escHtml(c.L) + "\" data-lines=\"" + rawLines.length + "\" data-keep=\"" + FOLD_KEEP + "\">" +
      "<div class=\"cb-h\">" +
        "<span class=\"lang\">" + escHtml(c.L) + "</span>" +
        "<button class=\"cb-insert\" title=\"Insert into current file\">→ Insert</button>" +
        "<button class=\"cb-newfile\" title=\"Insert into new file\">→ Insert new</button>" +
        "<button class=\"cb-run\" title=\"Run in terminal\">▶ Term</button>" +
        "<button class=\"cb-apply\" title=\"Apply patch to current file\">✔ Apply</button>" +
        "<button class=\"cb-copy\">⿻ Copy</button>" +
      "</div><code>" + highlighted + "</code>" +
      (foldable ? "<button class=\"cb-fold\">… Expand all " + rawLines.length + " lines</button>" : "") +
    "</pre>";
  }

  /* ─── KaTeX math rendering helpers ─────────────────────────────── */
  function renderMathSafe(tex, displayMode){
    if (typeof katex === "undefined") return "<code class=\"ic\">" + escHtml(tex) + "</code>";
    try {
      return katex.renderToString(tex, { displayMode: displayMode, throwOnError: false, output: "html" });
    } catch(e) {
      return "<code class=\"ic\">" + escHtml(tex) + "</code>";
    }
  }
  function renderMathBlock(m){
    return "<div class=\"math-block\">" + renderMathSafe(m.tex.trim(), true) + "</div>";
  }

  /* Extract the human-readable text from a run_shell result.
     shell.js returns a JSON object with a `text` field for normal exits;
     error/timeout paths return a plain string.  This helper handles both. */
  /* run_shell may hand the pane a JSON string or an already-parsed object; both have to end up
     as the human-readable output, never as the envelope it arrived in. */
  function getShellText(out) {
    var p = out;
    if (typeof out === 'string') {
      try { p = JSON.parse(out); } catch(e) { p = null; }
    }
    if (p && typeof p === 'object') {
      if (p.text !== undefined && p.text !== null) return String(p.text);
      if (typeof p.stdout === 'string') {
        return p.stderr ? p.stdout + '\n' + p.stderr : p.stdout;
      }
    }
    return out;
  }

  /* Strip ANSI escape codes and collapse \r-overwrite progress bars.
     tqdm/rich etc. use \r to rewrite the current line — keep only the last
     overwrite so 100 progress-bar frames become 1 clean line. */
  function stripAnsi(s) {
    s = String(s || '');
    /* Collapse \r overwrites: keep the last segment on each \n-line */
    s = s.split('\n').map(function(line) {
      /* CRLF: the \r before the \n is a line ending, not an overwrite — drop it first, or the
         "last segment" is the empty string and the whole line disappears from the card. */
      if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
      var parts = line.split('\r');
      return parts[parts.length - 1];
    }).join('\n');
    /* Strip ANSI/VT escape sequences */
    s = s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');           /* CSI: \e[...m */
    s = s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''); /* OSC: title etc. */
    s = s.replace(/\x1b[@-Z\\-_]/g, '');                    /* 2-byte escapes */
    /* Remove leftover non-printable control chars (\n and \t are kept) */
    s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    /* Collapse 3+ consecutive blank lines to 2 */
    s = s.replace(/\n{3,}/g, '\n\n');
    return s.trim();
  }

  function renderMd(s){
    /* ─── Whitelisted HTML passthrough (Issue #35) ───────────────
       Park raw <tag>/</tag> tokens for safe tags BEFORE any escaping
       so users / the model can use <details>, <kbd>, <mark>, etc.
       DOMPurify (loaded globally) sanitizes the final HTML as a
       defense-in-depth net for anything that slipped through. */
    var SAFE_HTML_TAGS = "details|summary|kbd|mark|sub|sup|abbr|ins|del|dfn|samp|var|br|hr|wbr|u|small|s|q|cite|figure|figcaption|p|strong|em|b|i|span|code|a|time|data|bdi|bdo|ruby|rt|rp|rb";
    var SAFE_TAG_RE = new RegExp(
      "<\\/?(?:" + SAFE_HTML_TAGS + ")(?:\\s+[a-zA-Z_:][\\w:.-]*(?:\\s*=\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s>]+))?)*\\s*\\/?>",
      "gi"
    );
    var htmlToks = [];
    function parkHtml(tok){
      htmlToks.push(tok);
      return "\uE000HTML" + (htmlToks.length - 1) + "\uE000";
    }
    /* Fenced code blocks are parked first: their triple backticks would otherwise be matched by
       the inline-code pass below, which reads ``` as a double-backtick span and swallows the
       whole block into a one-line code.ic with the newlines flattened. */
    var codes = [];
    _mdCodes = codes;
    /* A fenced block inside a quote keeps its ">" markers in the body, because parking runs
       before the quote lines are stripped. Drop the prefix when every non-empty line carries
       it; a block where ">" is simply part of the code is left alone. */
    function stripQuotePrefix(body){
      var lines = body.split("\n");
      var filled = 0, marked = 0;
      for (var qi = 0; qi < lines.length; qi++){
        if (!lines[qi].trim()) continue;
        filled++;
        if (/^\s*>/.test(lines[qi])) marked++;
      }
      if (!filled || marked !== filled) return body;
      return lines.map(function(l){ return l.replace(/^\s*(?:>\s?)+/, ""); }).join("\n");
    }
    s = String(s||"").replace(/(^[ \t]*(?:>[ \t]?)*)(`{3,})([^`\n]*)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*(?:>[ \t]?)*\2[ \t]*$/gm, function(_, prefix, fence, lang, code){
      var L = (lang || "plaintext").toLowerCase();
      var quoted = /^\s*>/.test(prefix || "");
      var raw = (quoted ? stripQuotePrefix(code) : code).replace(/\n$/, "");
      codes.push({L:L, raw:raw});
      /* The ">" prefix stays on the line: it is what keeps the placeholder inside the quote
         when the markdown line processor re-reads it. */
      return (prefix || "") + "\uE000CB" + (codes.length-1) + "\uE000";
    });

    /* Inline code must stay literal: a backtick span is text, so a tag written inside it is
       meant to be shown, not parsed. Without this the passthrough below lifts <span class="x">
       out of the span, parks it as HTML and puts it back after escaping — the tag then lands in
       the DOM for real and renders as an empty box. */
    var inlineCode = [];
    s = String(s||"").replace(/``[\s\S]*?``|`[^`\n]+`/g, function(tok){
      inlineCode.push(tok);
      return "\uE000IC" + (inlineCode.length - 1) + "\uE000";
    });
    s = String(s||"").replace(SAFE_TAG_RE, function(tok){ return parkHtml(tok); });

    /* Step 0: extract display math $$...$$, \[...\] and inline \(...\) as
       placeholders (before code blocks so that math inside ``` isn't touched). */
    var maths = [];
    function parkMath(tex, display){
      maths.push({ display: display, tex: tex });
      return "\uE000MATH" + (maths.length - 1) + "\uE000";
    }
    var src0 = String(s||"")
      /* display: $$...$$ */
      .replace(/\$\$([\s\S]*?)\$\$/g, function(_, tex){ return parkMath(tex, true); })
      /* display: \[...\] */
      .replace(/\\\[([\s\S]*?)\\\]/g, function(_, tex){ return parkMath(tex, true); })
      /* inline: \(...\) */
      .replace(/\\\(([\s\S]*?)\\\)/g, function(_, tex){ return parkMath(tex, false); })
    var src = String(src0||"");
    /* Step 1.5: extract raw HTML blocks as placeholders.
       When a line starts with a structural block-level HTML element
       (<table>, <ul>, <ol>, <dl>, <div>, <section>, <article>, <aside>,
       <header>, <footer>, <main>, <nav>, <blockquote>, <fieldset>)
       we collect lines until the root tag depth returns to 0, then park
       the whole block as \uE000HB{n}\uE000.  The Markdown line processor
       never sees the raw HTML; DOMPurify sanitises it in the final pass. */
    var htmlBlocks = [];
    var HB_TAGS = "table|ul|ol|dl|div|section|article|aside|header|footer|main|nav|blockquote|fieldset|h1|h2|h3|h4|h5|h6";
    var HB_START = new RegExp("^\\s*<(" + HB_TAGS + ")(\\s[^>]*)?>" , "i");
    (function(){
      var srcArr = src.split(/\r?\n/);
      var newArr = [];
      var si = 0;
      while (si < srcArr.length) {
        var sln = srcArr[si];
        var hbm = HB_START.exec(sln.trim());
        if (hbm) {
          var rtag = hbm[1].toLowerCase();
          var openRe  = new RegExp("<" + rtag + "[\\s>]", "gi");
          var closeRe = new RegExp("</" + rtag + "\\s*>", "gi");
          var bBuf = [sln];
          openRe.lastIndex = 0; closeRe.lastIndex = 0;
          var dep = (sln.match(openRe)||[]).length - (sln.match(closeRe)||[]).length;
          si++;
          while (si < srcArr.length && dep > 0) {
            var slk = srcArr[si];
            openRe.lastIndex = 0; closeRe.lastIndex = 0;
            dep += (slk.match(openRe)||[]).length - (slk.match(closeRe)||[]).length;
            bBuf.push(slk); si++;
          }
          htmlBlocks.push(bBuf.join("\n"));
          newArr.push("\uE000HB" + (htmlBlocks.length - 1) + "\uE000");
        } else { newArr.push(sln); si++; }
      }
      src = newArr.join("\n");
    })();
    var lines = src.split(/\r?\n/);
    var out = [];
    var paraBuf = [];
    function flushPara(){
      if (!paraBuf.length) return;
      var joined = paraBuf.join(" ");
      /* If a paragraph is JUST a code-block placeholder, emit it raw */
      var only = joined.match(/^\s*\uE000CB(\d+)\uE000\s*$/);
      if (only && codes[+only[1]]){
        out.push(buildCodeBlock(codes[+only[1]]));
      } else {
        /* If a paragraph is JUST a math placeholder, emit math block */
        var monly = joined.match(/^\s*\uE000MATH(\d+)\uE000\s*$/);
        if (monly){
          out.push(renderMathBlock(maths[+monly[1]]));
        } else {
          out.push("<p>" + renderInline(joined) + "</p>");
        }
      }
      paraBuf = [];
    }
    var i = 0;
    while (i < lines.length){
      var ln = lines[i];
      var m;
      /* Headers ## Foo */
      if ((m = ln.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/))){
        flushPara();
        var lvl = m[1].length + 1; if (lvl > 6) lvl = 6;
        out.push("<h" + lvl + " class=\"mh\">" + renderInline(m[2]) + "</h" + lvl + ">");
        i++; continue;
      }
      /* HR */
      if (/^\s*[-*_]{3,}\s*$/.test(ln)){
        flushPara(); out.push("<hr class=\"mhr\"/>"); i++; continue;
      }
      /* Standalone code-block placeholder line */
      if (/^\s*\uE000CB\d+\uE000\s*$/.test(ln)){
        flushPara();
        var idx = +ln.match(/\uE000CB(\d+)\uE000/)[1];
        if (codes[idx]) out.push(buildCodeBlock(codes[idx]));
        i++; continue;
      }
      /* Standalone display-math placeholder line */
      if (/^\s*\uE000MATH\d+\uE000\s*$/.test(ln)){
        flushPara();
        var midx = +ln.match(/\uE000MATH(\d+)\uE000/)[1];
        out.push(renderMathBlock(maths[midx]));
        i++; continue;
      }
      /* Standalone HTML-block placeholder line */
      if (/^\s*\uE000HB\d+\uE000\s*$/.test(ln)){
        flushPara();
        var hbIdx = +ln.match(/\uE000HB(\d+)\uE000/)[1];
        out.push("\uE000HBRAW" + hbIdx + "\uE000");
        i++; continue;
      }
      /* Table: header | sep */
      if (i+1 < lines.length && /\|/.test(ln) && /^\s*\|?\s*:?-{2,}/.test(lines[i+1])){
        flushPara();
        function splitRow(r){ var p = r.split("|").map(function(x){return x.trim();}); if (p.length && p[0]==="") p.shift(); if (p.length && p[p.length-1]==="") p.pop(); return p; }
        var head = splitRow(ln); i += 2;
        var rows = [];
        while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim() !== ""){ rows.push(splitRow(lines[i])); i++; }
        var ht = "<table class=\"mtbl\"><thead><tr>" + head.map(function(c){return "<th>" + renderInline(c) + "</th>";}).join("") + "</tr></thead><tbody>";
        ht += rows.map(function(r){ return "<tr>" + r.map(function(c){return "<td>" + renderInline(c) + "</td>";}).join("") + "</tr>"; }).join("");
        ht += "</tbody></table>";
        out.push(ht); continue;
      }
      /* Unordered list */
      if (/^\s*[-*+]\s+/.test(ln)){
        flushPara();
        var its = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])){ its.push(lines[i].replace(/^\s*[-*+]\s+/, "")); i++; }
        out.push("<ul class=\"mul\">" + its.map(function(x){return "<li>" + renderInline(x) + "</li>";}).join("") + "</ul>");
        continue;
      }
      /* Ordered list */
      if (/^\s*\d+\.\s+/.test(ln)){
        flushPara();
        var ord = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])){ ord.push(lines[i].replace(/^\s*\d+\.\s+/, "")); i++; }
        out.push("<ol class=\"mol\">" + ord.map(function(x){return "<li>" + renderInline(x) + "</li>";}).join("") + "</ol>");
        continue;
      }
      /* Blockquote */
      if (/^\s*>\s?/.test(ln)){
        flushPara();
        var bq = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])){ bq.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
        out.push("<blockquote class=\"mbq\">" + renderInline(bq.join(" ")) + "</blockquote>");
        continue;
      }
      /* Blank line = paragraph break */
      if (ln.trim() === ""){ flushPara(); i++; continue; }
      paraBuf.push(ln); i++;
    }
    flushPara();
    /* Final pass: restore ALL math placeholders (display + inline) anywhere
       they survived — inside <p>, <li>, <td>, <th>, <blockquote>, etc.
       Done after the markdown HTML is fully assembled so we don't have to
       worry about which sub-renderer escaped or transformed the placeholder. */
    var finalHtml = out.join("");
    /* Inline code is emitted here rather than handed back to renderInline: that pass runs the
       backtick regex a second time, and its greedy double-backtick branch then swallows a span
       containing ``` into one code.ic and leaves the placeholder inside it. */
    finalHtml = finalHtml.replace(/\uE000IC(\d+)\uE000/g, function(_, idx){
      var raw = inlineCode[+idx] || "";
      /* A backticked path is a file reference, not code: it becomes the same clickable link
         renderInline would have produced if it had seen the span. */
      var esc = escHtml(raw.replace(/^`+/, "").replace(/`+$/, ""));
      var fm = esc.match(new RegExp("^(" + FILE_LINK_PATH_RE + ")(?::(\\d+)(?::(\\d+))?)?$"));
      return fm ? makeFileLink(fm[1], fm[2], fm[3]) : "<code class=\"ic\">" + esc + "</code>";
    });
    /* A fenced block parked mid-block survives into quotes and list items as well, so the
       restore happens once over the whole output rather than per paragraph. */
    finalHtml = finalHtml.replace(/\uE000CB(\d+)\uE000/g, function(tok, idx){
      if (!codes[+idx]) return tok;
      return buildCodeBlock(codes[+idx]);
    });
    finalHtml = finalHtml.replace(/\uE000MATH(\d+)\uE000/g, function(_, idx){
      var m = maths[+idx];
      if (!m) return "";
      return m.display
        ? "<div class=\"math-block\">" + renderMathSafe(m.tex.trim(), true) + "</div>"
        : renderMathSafe(m.tex.trim(), false);
    });
    /* Restore raw HTML blocks FIRST so that any \uE000HTML{n}\uE000 tokens
       embedded inside them (parked by SAFE_TAG_RE before HB extraction) are
       still present when the HTML-token pass runs below. Reversing this order
       causes those embedded tokens to appear as literal "HTML12" text. */
    finalHtml = finalHtml.replace(/\uE000HBRAW(\d+)\uE000/g, function(_, idx){
      return htmlBlocks[+idx] || "";
    });
    /* Restore whitelisted HTML tag tokens (Issue #35).
       Must run AFTER HBRAW so tokens embedded inside HB blocks are caught. */
    finalHtml = finalHtml.replace(/\uE000HTML(\d+)\uE000/g, function(_, idx){
      return htmlToks[+idx] || "";
    });
    /* Defense-in-depth: DOMPurify strips anything not in the whitelist
       (scripts, event handlers, javascript: URIs, etc.). Code blocks and
       math output use plain tags & classes already on the allow-list. */
    if (typeof DOMPurify !== "undefined" && DOMPurify && DOMPurify.sanitize){
      try {
        finalHtml = DOMPurify.sanitize(finalHtml, {
          ADD_TAGS: ["details", "summary", "kbd", "mark", "sub", "sup", "abbr",
                     "ins", "del", "dfn", "samp", "var", "figure", "figcaption",
                     "h1", "h2", "h3", "h4", "h5", "h6",
                     "math", "annotation", "semantics", "mrow", "mi", "mo", "mn",
                     "msup", "msub", "mfrac", "msqrt", "mtext", "munder", "mover"],
          ADD_ATTR: ["open", "colspan", "rowspan", "data-path", "data-line",
                     "data-code", "data-lang", "data-lines", "data-keep",
                     "aria-hidden", "aria-label", "viewBox", "stroke", "stroke-width",
                     "stroke-linecap", "stroke-linejoin", "fill", "d"],
          FORBID_TAGS: ["script", "iframe", "object", "embed",
                        "style", "link", "meta", "base"],
          FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover",
                        "onfocus", "onblur", "onchange", "onsubmit",
                        "srcdoc", "formaction"],
          ALLOW_DATA_ATTR: true,
        });
      } catch(e){ /* fall through with unsanitized html */ }
    }
    return finalHtml;
  }

  /* ─── Throttled streaming render ────────────────────────────────
     Streaming chat responses can arrive as thousands of tiny chunks
     (one per token). Re-running the full renderMd → KaTeX → highlight
     pipeline on every chunk is O(N²) and freezes the webview for long
     replies (long code blocks, math, etc.). We coalesce updates into
     one DOM write per animation frame and force a final flush at
     transition points (newTurn, toolStart, replyEnd). */
  var _renderRafId = 0;
  var _renderLastTs = 0;
  function _doRender(){
    _renderRafId = 0;
    _renderLastTs = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    if (cur && cur.classList && cur.classList.contains("seg")){
      /* DEBUG: uncomment to trace rendering
      try {
        var out2 = renderMd(curText);
        if (curText.indexOf('`') >= 0 || curText.indexOf('$') >= 0) {
          console.log('[DEBUG render v2] IN:', JSON.stringify(curText), 'OUT:', JSON.stringify(out2));
        }
        }
        cur.innerHTML = out2;
      } catch(e){
        console.error('[DEBUG render] error:', e);
      } */
      try { cur.innerHTML = renderMd(curText); } catch(e){}
    }
  }
  function scheduleRender(){
    if (_renderRafId) return;
    _renderRafId = (typeof requestAnimationFrame === "function")
      ? requestAnimationFrame(_doRender)
      : setTimeout(function(){ _doRender(); }, 16);
  }
  function flushRender(){
    if (_renderRafId){
      if (typeof cancelAnimationFrame === "function") {
        try { cancelAnimationFrame(_renderRafId); } catch(e){ clearTimeout(_renderRafId); }
      } else { clearTimeout(_renderRafId); }
      _renderRafId = 0;
    }
    _doRender();
  }

  /* ─── #6 Phase 4 helper: per-message hover action bar ──────────── */
  /* Clean icon-only buttons (Copilot / ChatGPT style). SVGs use currentColor
     so they inherit the descriptionForeground / foreground colors on hover. */
  /* One sprite for the bar icons: each path is written once and every button is a <use>, so a
     change to an icon shape is a single edit instead of three copies of the same SVG. */
  document.body.insertAdjacentHTML("afterbegin",
    "<svg class=\"icon-sprite\" aria-hidden=\"true\">" +
      "<symbol id=\"i-copy\" viewBox=\"0 0 16 16\"><path fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.2\" stroke-linejoin=\"round\" d=\"M5.5 2.5h6a1 1 0 0 1 1 1v8M3.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z\"/></symbol>" +
      "<symbol id=\"i-regen\" viewBox=\"0 0 16 16\"><path fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M13.5 8a5.5 5.5 0 1 1-1.61-3.89M13.5 2.5v3h-3\"/></symbol>" +
      "<symbol id=\"i-edit\" viewBox=\"0 0 16 16\"><path fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M11.5 2.5l2 2-8 8H3.5v-2z\"/></symbol>" +
    "</svg>");
  function icon(name){
    return "<svg width=\"14\" height=\"14\" aria-hidden=\"true\"><use href=\"#i-" + name + "\"/></svg>";
  }
  var ICO_COPY  = icon("copy");
  var ICO_REGEN = icon("regen");
  var ICO_EDIT  = icon("edit");
  var _msgTimeFmt = new Intl.DateTimeFormat(undefined, { hour:'2-digit', minute:'2-digit', second:'2-digit' });
  var _msgTimeFullFmt = new Intl.DateTimeFormat(undefined, { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
  function timeHtml(ts){
    if (!ts) return "";
    var d = new Date(ts);
    var iso = d.toISOString();
    var short = _msgTimeFmt.format(d);
    var full = _msgTimeFullFmt.format(d);
    return "<time class=\"msgTime\" datetime=\"" + iso + "\" title=\"" + escHtml(full) + "\">" + escHtml(short) + "</time>";
  }

  /* A confirmation parks the turn until it is answered, so the card stays until a button is
     pressed. The command is shown whole, in a wrapping block — this is the reason the modal was
     replaced: it cut long commands off. A dangerous command also offers "allow for session";
     a plain Allow applies to this run only. */
  /* Live countdowns, so a session switch can stop them: the cards they belong to are removed with
     the feed, and a ticker on a detached node would keep running until it reached zero. */
  var _approvalTickers = [];

  function renderApprovalCard(m){
    if (es) es.style.display = "none";
    var d = document.createElement("div");
    d.className = "approval";
    d.dataset.id = m.id || "";
    var scoped = m.scoped === true;
    var waitMs = Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : 30000;
    d.innerHTML =
      "<div class=\"ap-hd\">" + escHtml(m.title || "Confirmation needed") + "</div>" +
      "<pre class=\"ap-detail\"></pre>" +
      "<div class=\"ap-ft\">" +
        "<button class=\"ap-allow\" type=\"button\">Allow once</button>" +
        (scoped ? "<button class=\"ap-session\" type=\"button\">Allow for session</button>" : "") +
        "<button class=\"ap-deny\" type=\"button\">Deny</button>" +
      "</div>" +
      "<div class=\"ap-tm\">" +
        "<span class=\"ap-tm-txt\"></span>" +
        "<span class=\"ap-tm-hold\">(<a class=\"ap-keep\" href=\"#\">keep waiting</a>)</span>" +
      "</div>";
    d.querySelector(".ap-detail").textContent = String(m.detail || "");
    var ft = d.querySelector(".ap-ft");
    var tm = d.querySelector(".ap-tm");
    var txt = d.querySelector(".ap-tm-txt");
    var left = Math.max(1, Math.round(waitMs / 1000));
    d._waitSec = left;
    txt.textContent = "auto-denies in " + left + " s";
    /* A local clock for the human only. The extension owns the real deadline, so a drifting
       countdown cannot keep a dead card alive or kill a live one. */
    var tick = setInterval(function(){
      left--;
      if (left <= 0) {
        clearInterval(tick);
        var at = _approvalTickers.indexOf(tick);
        if (at >= 0) _approvalTickers.splice(at, 1);
        tick = null;
        txt.textContent = "denying…";
        return;
      }
      txt.textContent = "auto-denies in " + left + " s";
    }, 1000);
    d._stopClock = function(){
      if (!tick) return;
      clearInterval(tick);
      var at = _approvalTickers.indexOf(tick);
      if (at >= 0) _approvalTickers.splice(at, 1);
      tick = null;
    };
    _approvalTickers.push(tick);
    function answer(allow, scope, label){
      d._stopClock();
      if (tm) tm.style.display = "none";
      vscode.postMessage({ type: "approvalAnswer", id: m.id, allow: allow, scope: scope });
      ft.innerHTML = "<span class=\"ap-done " + (allow ? "allowed" : "denied") + "\">" + label + "</span>";
    }
    d.querySelector(".ap-allow").addEventListener("click", function(){ answer(true, "once", "Allowed once"); });
    var sess = d.querySelector(".ap-session");
    if (sess) sess.addEventListener("click", function(){ answer(true, "session", "Allowed for session"); });
    d.querySelector(".ap-deny").addEventListener("click", function(){ answer(false, "", "Denied"); });
    /* Stop the clock but keep the card: the human came back and will answer himself. */
    d.querySelector(".ap-keep").addEventListener("click", function(e){
      if (e) e.preventDefault();
      d._stopClock();
      vscode.postMessage({ type: "approvalHold", id: m.id });
      tm.innerHTML = "<span class=\"ap-tm-txt\">no timeout</span>";
    });
    /* Above the tool line that reported the call: the question comes first, the command it
       produced sits below it. */
    var host = ensureBubble();
    var flow = host.querySelector(".flow");
    if (flow) {
      var last = flow.lastElementChild;
      if (last && (last.classList.contains("tl-wrap") || last.classList.contains("tl-group"))) flow.insertBefore(d, last);
      else flow.appendChild(d);
    } else host.appendChild(d);
    ascroll();
  }

  function actionBarHtml(isLast, ts){
    return "<div class=\"msgActs\">" +
      timeHtml(ts) +
      "<button class=\"ma ma-copy\" title=\"Copy\" aria-label=\"Copy\">" + ICO_COPY + "</button>" +
      (isLast ? "<button class=\"ma ma-regen\" title=\"Regenerate\" aria-label=\"Regenerate\">" + ICO_REGEN + "</button>" : "") +
    "</div>";
  }

  /* The user bubble carries the same bar as a reply: time first, then the actions. Edit lives
     here rather than on a click anywhere in the bubble — that click was stealing selections. */
  function userActsHtml(ts){
    return "<div class=\"msgU-acts\">" +
      timeHtml(ts) +
      "<button class=\"ma ma-copy\" title=\"Copy\" aria-label=\"Copy\">" + ICO_COPY + "</button>" +
      "<button class=\"ma ma-edit\" title=\"Edit\" aria-label=\"Edit\">" + ICO_EDIT + "</button>" +
    "</div>";
  }

  /* ─── #8 Phase 6: rich error card with optional Retry ────────── */
  function addErrorCard(m){
    if (es) es.style.display = "none";
    var d = document.createElement("div");
    d.className = "errCard";
    var title = escHtml(m.title || "Request failed");
    var body  = escHtml(m.text || "");
    var codeBadge = m.code ? "<span class=\"errCode\">HTTP " + m.code + "</span>" : "";
    var retryBtn = m.retryable ? "<button class=\"errRetry\">🔄 Retry</button>" : "";
    var rawDetails = m.raw && m.raw !== m.text
      ? "<details class=\"errRaw\"><summary>Raw error</summary><pre>" + escHtml(m.raw) + "</pre></details>"
      : "";
    d.innerHTML =
      "<div class=\"errHd\"><span class=\"errIco\">\u26a0</span><span class=\"errTitle\">" + title + "</span>" + codeBadge + "</div>" +
      "<div class=\"errBody\">" + body + "</div>" +
      "<div class=\"errFt\">" + retryBtn + "</div>" +
      rawDetails;
    if (thk && thk.parentNode === msgs) msgs.insertBefore(d, thk); else msgs.appendChild(d);
    ascroll();
  }

  /* Only the newest reply can be regenerated: the command always replays the last question,
     so a stale button on an older reply would re-run the wrong turn. */
  function demoteRegen(){
    var old = msgs.querySelectorAll(".msgActs .ma-regen");
    for (var i=0; i<old.length; i++) old[i].parentNode.removeChild(old[i]);
  }

  /* What a user bubble shows: instructions wrapped in <hidden-reminder> stay in data-orig-text
     (Edit sends them back whole) but never reach the feed. */
  function userShownText(text){
    return String(text || "")
      .replace(/<hidden-reminder>[\s\S]*?<\/hidden-reminder>/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  function add(role, text, ts, skill){
    if (es) es.style.display = "none";
    var d = document.createElement("div");
    if (role === "user"){
      demoteRegen();
      var idx = _userMsgCount++;
      d.className = "msgU";
      d.dataset.msgIdx = idx;
      d.dataset.origText = text || "";
      if (skill) d.dataset.skill = skill;
      var shown = userShownText(text);
      var skillHtml = skill
        ? '<div class="msgU-skill"><span class="skill-badge">' + escHtml('skill:' + skill) + '</span></div>'
        : '';
      d.innerHTML = skillHtml + "<div class=\"msgU-body\">" + escHtml(shown) + "</div>" + userActsHtml(ts);
    } else { d.className = "err"; d.textContent = text; }
    if (thk && thk.parentNode === msgs) msgs.insertBefore(d, thk); else msgs.appendChild(d);
    ascroll();
  }

  function ensureBubble(){
    if (curBubble) return curBubble;
    if (es) es.style.display = "none";
    var d = document.createElement("div");
    d.className = "msgA";
    d.innerHTML = "<div class=\"flow\"></div>";
    if (thk && thk.parentNode === msgs) msgs.insertBefore(d, thk); else msgs.appendChild(d);
    curBubble = d;
    cur = null;        /* no active text segment yet */
    curText = "";
    curThk = null;
    curThkHead = null;
    return d;
  }

  /* Stored replies keep their <ask> and <handoff> blocks so the prompt prefix still matches what
     the model produced; when replaying history the blocks are dropped from the view. Same rules as
     the streaming gates: only at the start of a line, never inside a fenced code block — otherwise
     an example in ``` would vanish from an old reply. */
  function stripMarkerMarkup(text, open, close){
    var s = String(text || "");
    var out = "";
    var i = 0;
    for (;;){
      var at = s.indexOf(open, i);
      if (at < 0){ out += s.slice(i); break; }
      var lineStart = at === 0 || s.charAt(at - 1) === "\n";
      var fences = (s.slice(0, at).match(/^```/gm) || []).length;
      if (!lineStart || fences % 2 === 1){
        out += s.slice(i, at + open.length);
        i = at + open.length;
        continue;
      }
      out += s.slice(i, at);
      var end = s.indexOf(close, at + open.length);
      if (end < 0){
        // A missing close tag means the reply was cut mid-block (abort, error). Dropping the rest
        // of the text would hide an answer the user already saw while it streamed.
        out += s.slice(at + open.length);
        i = s.length;
        break;
      }
      i = end + close.length;
    }
    return out;
  }

  function stripAskMarkup(s){
    return stripMarkerMarkup(stripMarkerMarkup(s, "<ask>", "</ask>"), "<handoff", "</handoff>")
      .replace(/\s+$/, "");
  }

  /* A passage may carry newlines: the model writes prose, not one-liners. Every line is quoted
     on its own so a multi-line selection stays one block. Shared by the ask panel, which quotes
     questions, and by the right-click menu. Leading spaces are kept: quoting code should not
     flatten its indentation. */
  function quoteLines(text){
    return String(text || "").split(/\r?\n/).map(function(l){ return "> " + l; }).join("\n");
  }

  /* ─── <ask> panel: questions the model asked ─────────────────────
     The answers are assembled into a markdown request and put into the
     composer ABOVE the draft, so the user can edit before sending. The panel
     is transient: it disappears after Insert, Dismiss, or the next turn. */
  function renderAskPanel(questions){
    if (!Array.isArray(questions) || !questions.length) return;
    var bubbles = msgs.querySelectorAll(".msgA");
    var host = curBubble || (bubbles.length ? bubbles[bubbles.length - 1] : ensureBubble());
    var flow = host.querySelector(".flow") || host;
    if (flow.querySelector(".askPanel")) return;   /* one panel per reply */

    var card = document.createElement("div");
    card.className = "askPanel";

    var hd = document.createElement("div");
    hd.className = "askHd";
    hd.textContent = "Answer " + questions.length + (questions.length === 1 ? " question" : " questions");
    card.appendChild(hd);

    var list = document.createElement("div");
    list.className = "askList";
    card.appendChild(list);

    var picked = {};
    var custom = {};

    questions.forEach(function(q, qi){
      var item = document.createElement("div");
      item.className = "askItem";

      var qt = document.createElement("div");
      qt.className = "askQ";
      qt.innerHTML = '<span class="askNum">' + (qi + 1) + '</span>' + escHtml(q.question);
      item.appendChild(qt);

      if (q.type === "text"){
        var ta = document.createElement("textarea");
        ta.className = "askTa";
        ta.rows = 2;
        ta.placeholder = "Your answer…";
        ta.addEventListener("input", function(){ custom[q.id] = ta.value; });
        item.appendChild(ta);
      } else {
        var opts = document.createElement("div");
        opts.className = "askOpts";
        (q.options || []).forEach(function(opt){
          var lab = document.createElement("label");
          lab.className = "askOpt";
          var box = document.createElement("input");
          box.type = q.type === "multi" ? "checkbox" : "radio";
          box.name = "ask_" + q.id;
          box.value = opt;
          box.addEventListener("change", function(){
            if (q.type === "multi"){
              var cur = picked[q.id] || [];
              var at = cur.indexOf(opt);
              if (box.checked && at < 0) cur.push(opt);
              if (!box.checked && at >= 0) cur.splice(at, 1);
              picked[q.id] = cur;
            } else {
              picked[q.id] = opt;
            }
          });
          lab.appendChild(box);
          lab.appendChild(document.createTextNode(" " + opt));
          opts.appendChild(lab);
        });
        item.appendChild(opts);

        if (q.allowCustom){
          var own = document.createElement("input");
          own.type = "text";
          own.className = "askOwn";
          own.placeholder = "Or type your own…";
          own.addEventListener("input", function(){ custom[q.id] = own.value; });
          item.appendChild(own);
        }
      }
      list.appendChild(item);
    });

    /* A question may carry newlines: the model writes prose, not one-liners. Every line is
       quoted on its own so a multi-line question stays one block instead of leaking its tail
       into the answers. Blocks are separated by a blank line; inside a block there is none. */
    function collect(){
      var blocks = [];
      questions.forEach(function(q){
        var own = String(custom[q.id] || "").trim();
        var parts = [];
        if (q.type === "multi") parts = (picked[q.id] || []).slice();
        else if (picked[q.id]) parts = [picked[q.id]];
        if (own) parts.push(own);
        /* The quoted question is the prompt, the plain lines under it are the answer. No
           bullets: a bullet would force every answer onto one line, and a multi-line answer
           is something the user types on purpose. */
        blocks.push([quoteLines(q.question), parts.length ? parts.join("\n") : "(no answer)"].join("\n"));
      });
      return blocks.join("\n\n");
    }

    var ft = document.createElement("div");
    ft.className = "askFt";

    var ins = document.createElement("button");
    ins.className = "askBtn";
    ins.textContent = "Done";
    ins.addEventListener("click", function(){
      var text = collect();
      var draft = String(inp.value || "").trim();
      /* Three newlines, not two: the first closes the last answer line, the other two leave a
         double blank line for whatever the user wants to write next. */
      inp.value = text + "\n\n\n" + draft;
      autosize();
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
      if (card.parentNode) card.parentNode.removeChild(card);
    });

    var dw = document.createElement("button");
    dw.className = "askBtn askBtnGhost";
    dw.textContent = "Dismiss";
    dw.addEventListener("click", function(){ if (card.parentNode) card.parentNode.removeChild(card); });

    ft.appendChild(ins);
    ft.appendChild(dw);
    card.appendChild(ft);
    flow.appendChild(card);
    ascroll();
  }

  /* Restore reasoning display: create an inline collapsible thinking chip
     inside .flow. Called once per turn when the first thinkingDelta arrives.
     curThkHead / curThk are read by the thinkingDelta, replyDelta and
     newTurn handlers — do not rename those variables. */
  function makeThinkChip() {
    ensureBubble();
    var flow = curBubble.querySelector('.flow');
    if (!flow) return;

    var slot = document.createElement('div');
    slot.className = 'think-slot';

    var head = document.createElement('div');
    head.className = 'thinkhead';
    // Fast mode reveals the header immediately: the user still has to see that
    // reasoning is happening, just not its text.
    head.style.display = _fastThinking ? 'inline-block' : 'none';
    head.innerHTML =
      '<span class="th-chev">' + (_fastThinking ? '\u25b8' : '\u25be') + '</span>' +
      '<span class="th-lbl">Thinking\u2026</span>';

    var body = document.createElement('pre');
    body.className = 'thinkblk';
    body.style.display = _fastThinking ? 'none' : 'block'; // fast: folded from the first token

    head.addEventListener('click', function() {
      var open = body.style.display === 'block';
      if (open) {
        body.style.display = 'none';
      } else {
        // Fast mode buffered the text outside the DOM; flush before revealing.
        // Append, not assign: the section may already hold text written before
        // fast mode was switched on, and the buffer holds only the tail since.
        if (_thkBuf){ body.textContent += _thkBuf; _thkBuf = ''; }
        body.style.display = 'block';
      }
      var chev = head.querySelector('.th-chev');
      if (chev) chev.textContent = open ? '\u25b8' : '\u25be';
    });

    slot.appendChild(head);
    slot.appendChild(body);
    flow.appendChild(slot);

    curThkHead = head;
    curThk = body;
    _thkBuf = '';
  }

  /* Group the trailing run of consecutive tool elements (.tl-wrap and .tool
     cards) into a collapsible .tl-group. Called when text starts streaming
     after tools (GH Copilot look-ahead fold). */
  function groupTrailingToolLines(){
    if (!curBubble) return;
    var flow = curBubble.querySelector(".flow");
    if (!flow) return;
    var children = Array.from(flow.children);
    /* Collect trailing tool elements (.tl-wrap prose lines AND .tool cards) */
    var trailing = [];
    for (var i = children.length - 1; i >= 0; i--){
      var el = children[i];
      if (el.classList.contains("tl-wrap") ||
          (el.classList.contains("tool") && !el.classList.contains("tl-group"))) {
        trailing.unshift(el);
      } else { break; }
    }
    if (trailing.length >= 2) makeToolGroup(flow, trailing);
  }

  /* Extract the short verb label from a tool element (prose line or card). */
  function getToolVerb(el) {
    if (el.classList.contains("tl-wrap")) {
      var proseEl = el.querySelector(".tl-prose");
      return proseEl ? proseEl.textContent.trim().split(/\s+/)[0] : "Tool";
    }
    var nmEl = el.querySelector(".nm");
    return nmEl ? nmEl.textContent.trim() : "Tool";
  }

  /* Build a GH-Copilot-style semantic summary from a group of tool nodes.
     Returns an HTML string (safe — all dynamic values go through escHtml/chip).
     Examples:
       read_file ×3 same file  → "Reviewed <chip>bg-shell.js</chip>"
       read_file ×2 diff files → "Read <chip>a.js</chip> <chip>b.js</chip>"
       grep_search             → "Searched <chip>pattern</chip>"
       run_shell ×2 powershell → "Ran <chip>powershell</chip> ×2"          */
  function makeSemanticLabel(nodes) {
    function chip(s) {
      return '<span class="tl-chip">' + escHtml(String(s || "")) + '</span>';
    }
    var reads = [], writes = [], searches = [], terms = [], shells = [], agents = [], others = [];
    nodes.forEach(function(el) {
      /* Determine kind from the .k-* class on the inner .tl or card root */
      var tlEl = el.classList.contains("tl-wrap") ? el.querySelector(".tl") : el;
      var kind = "other";
      ["read", "write", "search", "term", "shell", "plan", "agent"].forEach(function(k) {
        if (tlEl && tlEl.classList.contains("k-" + k)) kind = k;
      });
      /* Primary <code> in .tl-prose holds the key target value */
      var codeEl = el.querySelector(".tl-prose code");
      var rawTarget = codeEl ? codeEl.textContent.trim()
                             : (el.querySelector(".tgt") ? el.querySelector(".tgt").textContent.trim() : "");
      /* Filename only (strip directory prefix) */
      var filename = rawTarget ? rawTarget.split(/[\/\\]/).pop() : "";
      if (kind === "read") {
        reads.push(filename || rawTarget);
      } else if (kind === "write") {
        writes.push(filename || rawTarget);
      } else if (kind === "search") {
        searches.push(rawTarget);
      } else if (kind === "term") {
        /* read_terminal rows carry the terminal name as the target — there is no program. */
        terms.push(rawTarget);
      } else if (kind === "shell" && el.classList.contains("tl-wrap")) {
        /* The program is what a reader recognises here — the verb already says what the row is,
           so the chip must not repeat it: "Ran <npm>", not "Ran <Ran>". */
        var prog = String(rawTarget || "").split(/\s+/)[0].split(/[\/\\]/).pop();
        shells.push({ prog: prog, verb: getToolVerb(el) });
      } else if (kind === "agent") {
        agents.push(rawTarget);
      } else {
        others.push(getToolVerb(el));
      }
    });

    var parts = [];

    if (reads.length > 0) {
      var uniq = [];
      reads.forEach(function(v) { if (v && uniq.indexOf(v) < 0) uniq.push(v); });
      if (uniq.length === 1) {
        parts.push("Reviewed " + chip(uniq[0]));
      } else if (uniq.length <= 3) {
        parts.push("Read " + uniq.map(chip).join(" "));
      } else {
        parts.push("Read " + reads.length + " files");
      }
    }

    if (writes.length > 0) {
      var uniq = [];
      writes.forEach(function(v) { if (v && uniq.indexOf(v) < 0) uniq.push(v); });
      if (uniq.length === 1) parts.push("Edited " + chip(uniq[0]));
      else parts.push("Edited " + writes.length + " files");
    }

    if (searches.length > 0) {
      if (searches.length > 1) {
        parts.push("Searched \xd7" + searches.length);
      } else {
        var pat = searches[0];
        parts.push(pat && pat.length <= 40 ? "Searched " + chip(pat) : "Searched");
      }
    }

    if (terms.length > 0) {
      var tuniq = [];
      terms.forEach(function(v) { if (v && tuniq.indexOf(v) < 0) tuniq.push(v); });
      if (tuniq.length === 1) {
        parts.push("Read " + chip(tuniq[0]) + (terms.length > 1 ? " \xd7" + terms.length : ""));
      } else if (tuniq.length > 1) {
        parts.push("Read " + tuniq.map(chip).join(" ") + (terms.length > tuniq.length ? " \xd7" + terms.length : ""));
      } else {
        parts.push("Read \xd7" + terms.length);
      }
    }

    if (shells.length > 0) {
      /* Background jobs say "Started", foreground ones "Ran": use the row's own verb when the
         group agrees on one, and fall back to "Ran" for a mixed run. */
      var verbs = [];
      shells.forEach(function(s) { if (s.verb && verbs.indexOf(s.verb) < 0) verbs.push(s.verb); });
      var lead = verbs.length === 1 ? escHtml(verbs[0]) : "Ran";
      var progs = [];
      shells.forEach(function(s) { if (s.prog && progs.indexOf(s.prog) < 0) progs.push(s.prog); });
      if (shells.length === 1) {
        parts.push(lead + " " + chip(progs[0] || "a command"));
      } else if (progs.length === 1) {
        parts.push(lead + " " + chip(progs[0]) + " \xd7" + shells.length);
      } else {
        parts.push(lead + " " + shells.length + " commands");
      }
    }

    if (agents.length > 0) {
      parts.push("Sub-agent" + (agents.length > 1 ? " \xd7" + agents.length : ""));
    }

    var otherCounts = {};
    others.forEach(function(v) { otherCounts[v] = (otherCounts[v] || 0) + 1; });
    Object.keys(otherCounts).forEach(function(v) {
      parts.push(otherCounts[v] > 1 ? chip(v) + " \xd7" + otherCounts[v] : chip(v));
    });

    /* Fallback to mechanical label if nothing matched */
    if (!parts.length) {
      var verbCounts = {};
      nodes.forEach(function(el) {
        var v = getToolVerb(el);
        verbCounts[v] = (verbCounts[v] || 0) + 1;
      });
      return Object.keys(verbCounts).map(function(v) {
        return verbCounts[v] > 1 ? escHtml(v) + " \xd7" + verbCounts[v] : escHtml(v);
      }).join(" &amp; ");
    }

    return parts.join(" &amp; ");
  }

  /* Wrap a contiguous array of tool nodes into a single collapsible .tl-group. */
  function makeToolGroup(flow, nodes) {
    if (!nodes || nodes.length < 2) return;
    var labelHtml = makeSemanticLabel(nodes);
    var firstIco = nodes[0].querySelector(".ico");
    var icoHtml = firstIco ? firstIco.outerHTML : "";
    var grp = document.createElement("div");
    grp.className = "tl-group";
    var sumRow = document.createElement("div");
    sumRow.className = "tl-summary";
    sumRow.innerHTML = icoHtml + "<span class=\"tl-prose\">" + labelHtml + "</span><span class=\"tl-chev\">\u2228</span>";
    var listEl = document.createElement("div");
    listEl.className = "tl-list";
    /* Insert group in place of first node, then migrate all nodes into listEl */
    flow.insertBefore(grp, nodes[0]);
    nodes.forEach(function(n){ listEl.appendChild(n); });
    grp.appendChild(sumRow);
    grp.appendChild(listEl);
    (function(g){ sumRow.addEventListener("click", function(){ g.classList.toggle("open"); }); })(grp);
    return grp;
  }

  /* Scan the entire .flow and group ALL contiguous runs of tool elements.
     Called at replyEnd so every tool sequence (mid-turn or trailing) is folded. */
  function groupAllToolRuns() {
    if (!curBubble) return;
    var flow = curBubble.querySelector(".flow");
    if (!flow) return;
    /* Snapshot children before any DOM mutation */
    var children = Array.from(flow.children);
    var runs = [];
    var current = [];
    children.forEach(function(el) {
      var isTool = (el.classList.contains("tl-wrap") ||
                    (el.classList.contains("tool") && !el.classList.contains("tl-group")));
      if (isTool) {
        current.push(el);
      } else {
        if (current.length >= 2) runs.push(current.slice());
        current = [];
      }
    });
    if (current.length >= 2) runs.push(current);
    runs.forEach(function(run){ makeToolGroup(flow, run); });
  }

  /* Progressive live grouping: called after each toolResult.
     Dissolves any previous groups, then re-groups all completed (non-running)
     consecutive tool elements into one collapsible group, leaving the actively
     running tool visible below it. Preserves the user open/closed state. */
  function liveGroupCompleted() {
    if (!curBubble) return;
    var flow = curBubble.querySelector(".flow");
    if (!flow) return;
    /* Preserve open state of any existing group before dissolving */
    var existingGroups = Array.from(flow.querySelectorAll(":scope > .tl-group"));
    var wasOpen = existingGroups.some(function(g){ return g.classList.contains("open"); });
    /* Dissolve all existing groups back into the flow (preserving document order) */
    existingGroups.forEach(function(grp) {
      var list = grp.querySelector(".tl-list");
      if (list) Array.from(list.children).forEach(function(c){ flow.insertBefore(c, grp); });
      grp.remove();
    });
    /* Re-group consecutive COMPLETED (non-running) tool elements */
    var children = Array.from(flow.children);
    var runs = [], current = [];
    children.forEach(function(el) {
      var isTool = el.classList.contains("tl-wrap") ||
                   (el.classList.contains("tool") && !el.classList.contains("tl-group"));
      var isRunning = el.classList.contains("run") ||
                      !!(el.querySelector && el.querySelector(".tl.run"));
      if (isTool && !isRunning) {
        current.push(el);
      } else {
        if (current.length >= 2) runs.push(current.slice());
        current = [];
      }
    });
    if (current.length >= 2) runs.push(current);
    if (!runs.length) return;
    runs.forEach(function(run) {
      var grp = makeToolGroup(flow, run);
      if (grp && wasOpen) {
        grp.classList.add("open");
        var list = grp.querySelector(".tl-list");
        /* Scroll to bottom so the latest completed entry is visible */
        if (list) list.scrollTop = list.scrollHeight;
      }
    });
  }

  /* Ensure there is a current text segment to stream markdown into.
     A new segment is created after each tool card so text/tool order is
     preserved (Copilot-style interleaving). When text arrives AFTER tools,
     group those trailing tool lines first (GH Copilot look-ahead fold). */
  function ensureTextSegment(){
    ensureBubble();
    if (cur && cur.classList && cur.classList.contains("seg")) return cur;
    groupTrailingToolLines();
    var seg = document.createElement("div");
    seg.className = "msgC seg";
    curBubble.querySelector(".flow").appendChild(seg);
    cur = seg;
    curText = "";
    return seg;
  }

  function shortArgs(s){
    var o = parseArgs(s);
    /* parseArgs never throws and returns {} for junk, so fall back to the raw text here. */
    return Object.keys(o).length ? JSON.stringify(o) : String(s||"").slice(0,200);
  }
  /* Copilot-style verb + target extraction (e.g. "Read crates/core/src/lib.rs") */
  var TOOL_META = {
    read_file:        { verb:"Read",               icon:"codicon-file",          kind:"read"   },
    write_file:       { verb:"Edited",             icon:"codicon-edit",          kind:"write"  },
    str_replace_in_file: { verb:"Replaced",        icon:"codicon-edit",          kind:"write"  },
    apply_patch:      { verb:"Patched",            icon:"codicon-diff",          kind:"write"  },
    list_dir:         { verb:"Listed",             icon:"codicon-folder-opened", kind:"read"   },
    find_files:       { verb:"Found",              icon:"codicon-files",         kind:"read"   },
    grep_search:      { verb:"Searched",           icon:"codicon-search",        kind:"search" },
    web_search:       { verb:"Searched web",       icon:"codicon-globe",         kind:"search" },
    web_fetch:        { verb:"Fetched",            icon:"codicon-cloud-download",kind:"read"   },
    fetch_top:        { verb:"Fetched top",        icon:"codicon-cloud-download",kind:"read"   },
    run_shell:        { verb:"Ran",                icon:"codicon-terminal",      kind:"shell"  },
    run_shell_bg:     { verb:"Started",            icon:"codicon-terminal",      kind:"shell"  },
    read_terminal:    { verb:"Read",               icon:"codicon-terminal",      kind:"term"   },
    update_plan:      { verb:"Updated plan",       icon:"codicon-checklist",     kind:"plan"   },
    save_plan:        { verb:"Saved plan",         icon:"codicon-save",          kind:"plan"   },
    spawn_agent:      { verb:"Spawned",            icon:"codicon-robot",         kind:"agent"  },
    skill_invoke:     { verb:"Invoked",            icon:"codicon-play",          kind:"other"  },
    skill_create:     { verb:"Created",            icon:"codicon-add",           kind:"other"  },
    revert_last_turn: { verb:"Reverted",           icon:"codicon-discard",       kind:"write"  },
    get_diagnostics:  { verb:"Checked diagnostics",icon:"codicon-warning",       kind:"read"   },
    get_editor_context: { verb:"Read editor",      icon:"codicon-file-code",     kind:"read"   },
    git_status:       { verb:"Checked status",     icon:"codicon-source-control",kind:"read"   },
    git_diff:         { verb:"Diffed",             icon:"codicon-diff",          kind:"read"   },
    git_log:          { verb:"Read log",           icon:"codicon-history",       kind:"read"   },
    diff_files:       { verb:"Compared",           icon:"codicon-diff",          kind:"read"   },
    find_references:  { verb:"Found refs",         icon:"codicon-references",    kind:"read"   },
    go_to_definition: { verb:"Jumped",             icon:"codicon-go-to-file",    kind:"read"   },
    memory_read:      { verb:"Read memory",        icon:"codicon-book",          kind:"read"   },
    memory_write:     { verb:"Wrote memory",       icon:"codicon-book",          kind:"write"  },
    watch:            { verb:"Watched",            icon:"codicon-eye",           kind:"other"  },
    yield_turn:       { verb:"Yielded",            icon:"codicon-debug-pause",   kind:"other"  }
  };
  /* Args arrive as a JSON string; the row needs them once, so every helper accepts either
     form and the caller parses a single time. */
  function parseArgs(a){
    if (a && typeof a === "object") return a;
    try { return JSON.parse(a || "{}") || {}; } catch(e){ return {}; }
  }
  /* The row starts with a short verb; tools without an entry fall back to their own name. */
  function toolMeta(name){
    return TOOL_META[name] || { verb:name, icon:"codicon-tools", kind:"other" };
  }
  /* The argument that names the target differs per tool: a path for files, a query for a search,
     a URL for a fetch, a symbol for a jump. One chain, so the row and the detail header cannot
     drift apart when a tool is added. */
  function toolTgt(o){
    var v = o.path || o.file || o.query || o.pattern || o.command ||
            o.url || o.name || o.symbol || o.path_a || o.title || o.section || o.reason || "";
    return String(v);
  }
  /* Targets that need more than the generic chain: a file pair, a symbol with its file, or the
     patched path (with a count when the patch touched several files). Returns null when the
     generic chain applies. Both renderers read this one place, so they cannot drift. */
  function toolTgtParts(name, o){
    if (name === "diff_files"){
      var a = String(o.path_a || ""), b = String(o.path_b || "");
      var pair = a && b ? a + " \u2194 " + b : (a || b);
      return pair ? [{ t: pair, code: true }] : null;
    }
    if (name === "find_references" || name === "go_to_definition"){
      var sym = String(o.symbol || ""), at = String(o.path || "");
      if (!sym && !at) return null;
      var parts = [{ t: sym || at, code: true }];
      if (sym && at) parts.push({ t: " in ", code: false }, { t: at, code: true });
      return parts;
    }
    if (name === "apply_patch"){
      /* A "+++ " line inside a hunk is content, not a header: count it only when it follows a
         "--- " line. A deletion writes "+++ /dev/null", so the old path is the real target. */
      var lines = String(o.patch || "").split(/\r?\n/), files = [];
      for (var i = 1; i < lines.length; i++) {
        if (lines[i].indexOf("+++ ") !== 0 || lines[i - 1].indexOf("--- ") !== 0) continue;
        var plus = lines[i].slice(4).replace(/^b\//, "").trim();
        var minus = lines[i - 1].slice(4).replace(/^a\//, "").trim();
        var path = plus && plus !== "/dev/null" ? plus : minus;
        if (path && path !== "/dev/null" && files.indexOf(path) < 0) files.push(path);
      }
      if (!files.length) return null;
      var out = [{ t: files[0], code: true }];
      if (files.length > 1) out.push({ t: " +" + (files.length - 1), code: false });
      return out;
    }
    return null;
  }
  function toolTarget(name, argStr){
    var o = parseArgs(argStr);
    if (!o || typeof o !== "object") return "";
    if (name === "read_file"){
      var p = o.path || o.file || ""; if (!p) return "";
      if (o.start_line || o.end_line) return p + ", lines " + (o.start_line||1) + " to " + (o.end_line||"end");
      return p;
    }
    if (name === "write_file") return o.path || o.file || "";
    if (name === "list_dir") return o.path || o.dir || ".";
    if (name === "grep_search") return (o.pattern || o.query || "") + (o.path ? "  in " + o.path : "");
    if (name === "run_shell" || name === "run_shell_bg") {
      /* No slice: this feeds the row title and the detail header, both of which wrap or
         ellipsise on their own. A leading "cd … &&" is dropped from the title; the pane below
         keeps the full command, which is what actually ran. */
      return String(o.command || o.cmd || "").replace(/^(?:cd\s+\S+\s*&&\s*)+/i, "").trim();
    }
    if (name === "read_terminal"){
      var tn = o.terminal ? String(o.terminal) : "active terminal";
      /* What the detail header names: the cursor when following, the tail length when polling. */
      return tn + (o.since ? ", since " + o.since : (o.lastN ? ", last " + o.lastN : ""));
    }
    if (name === "update_plan"){
      var p = (o.plan && o.plan.length) ? o.plan : [];
      return p.length ? (p.length + " step" + (p.length>1?"s":"")) : "";
    }
    if (name === "spawn_agent") return o.description || (o.prompt && String(o.prompt).slice(0, 80)) || "";
    if (name === "watch") return String(o.description || (o.condition && o.condition.kind) || "");
    var special = toolTgtParts(name, o);
    if (special) return special.map(function(x){ return x.t; }).join("");
    return toolTgt(o);
  }

  /* Build an HTML prose sentence for a tool call (safe — all values go through escHtml/code). */
  function toolProseHtml(name, argStr){
    var o = parseArgs(argStr);
    function code(s){ return "<code>" + escHtml(String(s||" ")) + "</code>"; }
    var verb = escHtml(toolMeta(name).verb);
    if (name === "read_file"){
      var p = o.path || o.file || ""; if (!p) return verb;
      var loc = (o.start_line || o.end_line) ? ", lines " + (o.start_line||1) + " to " + (o.end_line||"end") : "";
      return verb + " " + code(p) + escHtml(loc);
    }
    if (name === "write_file") return verb + " " + code(o.path || o.file || "");
    if (name === "list_dir")   return verb + " " + code(o.path || o.dir || ".");
    if (name === "grep_search"){
      var pat = o.pattern || o.query || "";
      var inPath = o.path || o.dir || "";
      return verb + " for " + code(pat) + (inPath ? " in " + code(inPath) : "");
    }
    if (name === "run_shell" || name === "run_shell_bg"){
      var cmd = String(o.command || o.cmd || "").replace(/^(?:cd\s+\S+\s*&&\s*)+/i, "").trim();
      /* No slice here: .tl-prose has text-overflow:ellipsis, so the cut happens at whatever
         width the row actually has. The full command lives in the title and in the detail pane.
         A leading "cd … &&" is dropped from the row but kept in the pane, which shows what ran. */
      return verb + " " + code(cmd);
    }
    if (name === "read_terminal"){
      var tn = o.terminal ? String(o.terminal) : "active terminal";
      /* Terminal name is the chip; the request detail sits beside it:
         "Read Deep Copilot, since 9:59007" / "Read Deep Copilot, last 1". */
      var det = o.since ? ", since " + o.since : (o.lastN ? ", last " + o.lastN : "");
      return verb + " " + code(tn) + escHtml(det);
    }
    if (name === "update_plan"){
      var steps = (o.plan && o.plan.length) ? o.plan : [];
      return verb + (steps.length ? " " + code(steps.length + " step" + (steps.length > 1 ? "s" : "")) : "");
    }
    if (name === "spawn_agent"){
      var lbl = String(o.description || (o.prompt && String(o.prompt).slice(0,60)) || "");
      return verb + (lbl ? " " + code(lbl) : "");
    }
    if (name === "watch"){
      var watchLbl = String(o.description || (o.condition && o.condition.kind) || "");
      return verb + (watchLbl ? " " + code(watchLbl) : "");
    }
    var special = toolTgtParts(name, o);
    if (special){
      return verb + " " + special.map(function(x){ return x.code ? code(x.t) : escHtml(x.t); }).join("");
    }
    var tgt = toolTgt(o);
    return verb + (tgt ? " " + code(tgt) : "");
  }

  /* Prose line tool row — no expandable body, result appended inline. */
  function addToolLine(id, name, args){
    ensureBubble();
    var holder = curBubble.querySelector(".flow");
    var wrap = document.createElement("div");
    wrap.className = "tl-wrap";
    var d = document.createElement("div");
    var argsObj = parseArgs(args);
    var meta = toolMeta(name);
    d.className = "tl run k-" + meta.kind;
    d.innerHTML =
      "<i class=\"ico codicon " + escHtml(meta.icon) + "\"></i>" +
      "<span class=\"tl-prose\">" + toolProseHtml(name, argsObj) + "</span>" +
      "<span class=\"tl-res\"></span>" +
      "<span class=\"tl-exp codicon codicon-chevron-right\" title=\"Expand\"></span>";
    var detail = document.createElement("div");
    detail.className = "tl-detail";
    /* A row is expandable only when it has something to show: the top line carries the full
       target, so a row whose result never arrives (cancelled, failed before dispatch) still
       opens to it. Rows without a target stay inert until a result gives them a body. */
    var cmdPre = document.createElement("pre");
    cmdPre.className = "tl-cmd";
    if (name === "run_shell" || name === "run_shell_bg"){
      /* The pane shows what actually runs, so a leading "cd … &&" stays here — only the row
         title drops it. Any trimming in this pane would hide the command the user is auditing. */
      cmdPre.textContent = "> " + String(argsObj.command || argsObj.cmd || "");
    } else {
      cmdPre.textContent = toolTarget(name, argsObj);
    }
    var hasTarget = !!cmdPre.textContent && cmdPre.textContent !== "> ";
    if (hasTarget){
      detail.appendChild(cmdPre);
      d.classList.add("has-detail");
    }
    wrap.appendChild(d);
    wrap.appendChild(detail);
    holder.appendChild(wrap);
    if (cur && cur.classList && cur.classList.contains("seg")) { flushRender(); cur.setAttribute("data-raw", curText || ""); }
    cur = null; curText = "";
    /* Toggle expand on row click — only active after has-detail is set */
    d.addEventListener("click", function(){
      if (!d.classList.contains("has-detail")) return;
      var open = d.classList.toggle("open");
      detail.style.display = open ? "block" : "none";
      var rec = toolMap.get(id); if (rec) rec._userToggled = true;
    });
    toolMap.set(id, { root:d, body:detail, status:d.querySelector(".tl-res"), isLine:true, name:name, args:args, _startedAt:Date.now(), _userToggled:false });
    ascroll();
    return d;
  }

  function addToolCard(id, name, args, opts){
    opts = opts || {};
    ensureBubble();
    var holder = curBubble.querySelector(".flow");
    var d = document.createElement("div");
    var argsObj = parseArgs(args);
    var meta = toolMeta(name);
    d.className = "tool run k-" + meta.kind;
    var target = toolTarget(name, argsObj);
    var statusTxt = opts.approval ? "Awaiting approval" : "…";
    d.innerHTML = 
      "<div class=\"h\">" +
        "<span class=\"chev\">▶</span>" +
        "<i class=\"ico codicon " + escHtml(meta.icon) + "\"></i>" +
        "<span class=\"nm\">" + escHtml(meta.verb) + "</span>" +
        "<span class=\"tgt\" title=\"" + escHtml(target) + "\">" + escHtml(target) + "</span>" +
        "<span class=\"st\">" + escHtml(statusTxt) + "</span>" +
      "</div>" +
      "<div class=\"b\"><div class=\"out\"></div></div>";
    holder.appendChild(d);
    /* Tool card breaks the current text run; next replyDelta will start a new segment. */
    if (cur && cur.classList && cur.classList.contains("seg")) cur.setAttribute("data-raw", curText || "");
    cur = null; curText = "";
    d.querySelector(".h").addEventListener("click", function(){
      d.classList.toggle("open");
      /* User manually toggled — lock against auto-collapse on completion */
      var rec = toolMap.get(id); if (rec) rec._userToggled = true;
    });
    /* run_shell: start expanded so the live stdout tail is visible while
       the command is running (GH Copilot terminal-card convention).
       On completion, toolResult() will collapse it iff success and the user
       hasn't manually toggled. */
    if (name === "run_shell" && !opts.approval) {
      d.classList.add("open");
    }
    if (opts.approval){
      d.classList.add("open");
      var ap = document.createElement("div");
      ap.className = "approve";
      ap.innerHTML = "<button class=\"btn-yes\">Approve</button><button class=\"btn-no\">Reject</button>";
      d.appendChild(ap);
      ap.querySelector(".btn-yes").addEventListener("click", function(){
        vscode.postMessage({type:"approve", id:id, decision:true}); ap.remove();
        d.querySelector(".st").textContent = "Running";
      });
      ap.querySelector(".btn-no").addEventListener("click", function(){
        vscode.postMessage({type:"approve", id:id, decision:false}); ap.remove();
        d.querySelector(".st").textContent = "Rejected"; d.classList.remove("run"); d.classList.add("err");
      });
    }
    toolMap.set(id, {
      root:d, body:d.querySelector(".b .out"), status:d.querySelector(".st"),
      name:name, args:args,
      _startedAt: Date.now(),
      _liveBuf: "",          /* accumulated streamed bytes (shell live tail)   */
      _userToggled: false,   /* set when user clicks header — locks auto-state */
    });
    ascroll();
    return d;
  }

  /* ─── Side panel renderers ─────────────────────────────────────────── */
  var ICONS = {pending:"⬜", in_progress:"🔄", done:"✅", blocked:"🚧"};
  function normStatus(s){
    var v = String(s || "").toLowerCase();
    if (v === "completed" || v === "complete" || v === "done") return "done";
    if (v === "inprogress") return "in_progress";
    if (v === "in_progress") return "in_progress";
    if (v === "blocked") return "blocked";
    return "pending";
  }
  function stepTitle(s, i){
    var t = (s && (s.title || s.text || s.step || s.content)) || "";
    t = String(t).trim();
    return t || ("Step " + (i + 1));
  }

  // ─── Pending-edits panel (Copilot-style review of agent writes) ─────────
  var _peWired = false;
  var peSid = null;   // the session the visible list belongs to
  function _wirePendingEdits(){
    if (_peWired) return;
    var panel = document.getElementById('pending-edits-panel');
    if (!panel) return;
    _peWired = true;
    var keepAll    = document.getElementById('pe-keep-all');
    var discardAll = document.getElementById('pe-discard-all');
    if (keepAll)    keepAll.addEventListener('click',    function(){ vscode.postMessage({ type: 'keepAllEdits', sid: peSid }); });
    if (discardAll) discardAll.addEventListener('click', function(){ vscode.postMessage({ type: 'discardAllEdits', sid: peSid }); });
  }
  function _peLabel(key, fallback){
    /* uses keys placed on the panel header via data attrs would require more
       HTML plumbing; for now we keep the labels English-driven via fallback */
    return fallback;
  }
  function renderPendingEdits(items, sid){
    peSid = sid || null;
    var panel = document.getElementById('pending-edits-panel');
    if (!panel) return;
    _wirePendingEdits();
    if (!items || !items.length){
      panel.style.display = 'none';
      return;
    }
    panel.style.display = 'flex';
    var cnt = document.getElementById('pe-count');
    if (cnt) cnt.textContent = String(items.length);
    var list = document.getElementById('pe-list');
    if (!list) return;
    list.innerHTML = '';
    items.forEach(function(it){
      var li = document.createElement('li');
      li.className = 'pe-item';
      li.title = it.path || it.rel || '';
      /* clicking the row opens the native diff editor */
      li.addEventListener('click', function(ev){
        if (ev.target && ev.target.closest && ev.target.closest('.pe-actions')) return;
        vscode.postMessage({ type: 'openEditDiff', path: it.path });
      });

      var name = document.createElement('span');
      name.className = 'pe-item-name';
      var rel = String(it.rel || it.path || '');
      var slash = rel.lastIndexOf('/');
      if (slash >= 0){
        var dir = document.createElement('span');
        dir.className = 'pe-dir';
        dir.textContent = rel.slice(0, slash + 1);
        name.appendChild(dir);
        name.appendChild(document.createTextNode(rel.slice(slash + 1)));
      } else {
        name.textContent = rel;
      }
      li.appendChild(name);

      if (it.isNew || it.isDelete || it.binary){
        var tag = document.createElement('span');
        tag.className = 'pe-tag';
        tag.textContent = it.binary ? 'binary' : it.isNew ? 'new' : 'deleted';
        li.appendChild(tag);
      }

      var stats = document.createElement('span');
      stats.className = 'pe-stats';
      if (it.added > 0){
        var a = document.createElement('span'); a.className = 'pe-add'; a.textContent = '+' + it.added; stats.appendChild(a);
      }
      if (it.removed > 0){
        var r = document.createElement('span'); r.className = 'pe-del'; r.textContent = '-' + it.removed; stats.appendChild(r);
      }
      li.appendChild(stats);

      var acts = document.createElement('span');
      acts.className = 'pe-actions';
      var bDiscard = document.createElement('button');
      bDiscard.className = 'pe-act-discard';
      bDiscard.title = 'Discard';
      bDiscard.textContent = '✕';
      bDiscard.addEventListener('click', function(ev){
        ev.stopPropagation();
        vscode.postMessage({ type: 'discardEdit', path: it.path, sid: peSid });
      });
      var bKeep = document.createElement('button');
      bKeep.className = 'pe-act-keep';
      bKeep.title = 'Keep';
      bKeep.textContent = '✓';
      bKeep.addEventListener('click', function(ev){
        ev.stopPropagation();
        vscode.postMessage({ type: 'keepEdit', path: it.path, sid: peSid });
      });
      acts.appendChild(bDiscard);
      acts.appendChild(bKeep);
      li.appendChild(acts);

      list.appendChild(li);
    });
  }

  function renderPlan(steps, todos){
    var allItems = [];
    (steps || []).forEach(function(s, i){
      var st = normStatus(s && s.status);
      allItems.push({ text: stepTitle(s, i), st: st });
    });
    // Only append todos if they are a distinct non-empty array
    if (todos && todos.length && todos !== steps){
      todos.forEach(function(t, i){
        var st = !!(t && t.done) ? "done" : normStatus(t && t.status);
        allItems.push({ text: stepTitle(t, i), st: st });
      });
    }
    if (!allItems.length){
      if (todoPop) todoPop.style.display = "none";
      return;
    }
    var done = allItems.filter(function(x){ return x.st === "done"; }).length;
    if (todoPopCnt) todoPopCnt.textContent = done + "/" + allItems.length;
    var html = "";
    allItems.forEach(function(item){
      html += "<li class=\"tp-item tp-" + item.st + "\"><span class=\"tp-ic\"></span><span class=\"tp-label\">" + escapeHtml(item.text) + "</span></li>";
    });
    if (todoPopList) todoPopList.innerHTML = html;
    if (todoPop) {
      todoPop.classList.remove("collapsed");
      todoPop.style.display = "flex";
      /* Auto-hide when all tasks are done */
      if (done === allItems.length) {
        setTimeout(function(){ if (todoPop) todoPop.style.display = "none"; }, 600);
      }
    }
  }
  function addTask(){ return null; }
  function updateTask(){ /* no-op since v0.16: Tasks panel removed; sessions drawer replaces it */ }

  /* ─── Footer / session metrics ─────────────────────────────────────── */
  function fmtCny(v){
    v = v || 0;
    if (v === 0) return "¥0.0000";
    if (v < 0.0001) return "¥" + v.toExponential(2);
    if (v < 1) return "¥" + v.toFixed(4);
    if (v < 10) return "¥" + v.toFixed(3);
    return "¥" + v.toFixed(2);
  }
  /* Up to three significant digits with a K/M suffix, so the pill keeps roughly
     the same width as the numbers grow (221K, 2.66K, 2.22M). */
  function fmtCompact(n){
    n = Number(n) || 0;
    if (n < 0) return "-" + fmtCompact(-n);
    function trim(s){ return s.indexOf(".") < 0 ? s : s.replace(/0+$/, "").replace(/\.$/, ""); }
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) return trim((n / 1e3).toFixed(n < 1e4 ? 2 : n < 1e5 ? 1 : 0)) + "K";
    return trim((n / 1e6).toFixed(n < 1e7 ? 2 : n < 1e8 ? 1 : 0)) + "M";
  }
  /* Cache share with a themed colour band: <50% red, 50-75% orange, >75% green. */
  function cacheBand(hit, total){
    var pct = total ? hit / total * 100 : 0;
    return { pct: pct, cls: pct >= 75 ? "val-ok" : pct >= 50 ? "val-mid" : "val-low" };
  }
  /* The pill follows the turn running right now; before its first request there
     is nothing to show. Emoji stand in for words to keep the line compact. */
  function renderTurn(tu){
    if (!tu || !tu.total_tokens){ ftTokens.innerHTML = "🔤--"; return; }
    var band = cacheBand(tu.prompt_cache_hit_tokens || 0, tu.prompt_tokens || 0);
    ftTokens.innerHTML =
      "🔤" + fmtCompact(tu.total_tokens) + " (" +
      "↘️" + fmtCompact(tu.prompt_tokens) + " " +
      "🔄" + '<span class="' + band.cls + '">' + band.pct.toFixed(1) + "%</span> " +
      "↗️" + fmtCompact(tu.completion_tokens) + ") / " +
      "🪙" + fmtCny(tu.cost_cny || 0).replace("¥", "");
  }
  /* One line for the tooltip: the session, whose numbers stay comparable. */
  function renderSessionTip(){
    var band = cacheBand(sess.cacheHit, sess.promptTotal);
    ftTokens.title = "Total turns " + (sess.turns || 0) + "; " +
      "tokens " + fmtCompact(sess.tokens) + " (" +
      "in " + fmtCompact(sess.promptTotal) + "; " +
      "cache " + fmtCompact(sess.cacheHit) + "=" + band.pct.toFixed(1) + "%; " +
      "out " + fmtCompact(sess.completion) + ") / " +
      fmtCny(sess.cost);
  }

  /* Opening a session restores the session numbers (they live in the store) and
     clears the turn pill: no turn has run in this panel yet. */
  function restoreTotals(t){
    sess.tokens      = t.total_tokens || 0;
    sess.completion  = t.completion_tokens || 0;
    sess.cost        = t.cost_cny || 0;
    sess.cacheHit    = t.cache_hit_tokens || 0;
    sess.promptTotal = t.prompt_tokens || 0;
    sess.turns       = t.turns || 0;
    renderTurn(null);
    renderSessionTip();
  }

  /* Peak / off-peak marker: ⏳ next to a two-layer ring. The background ring is the
     mode (green off-peak / red peak); the grey ring on top covers the share of the
     window already gone, so the mode colour shows in full when a window opens and
     is fully covered by the time it closes. The visible arc is HOURS_C minus
     dashoffset, which is why the offset counts what is LEFT. Everything drawn here
     (share of the window left, minutes left) arrives in `mode`. */
  function setPricingMode(mode){
    if (!ftHours) return;
    if (!mode || !mode.hourly){ ftHours.style.display = "none"; return; }
    ftHours.style.display = "flex";
    if (ftHoursBgPeak) ftHoursBgPeak.style.display = mode.off_peak ? "none" : "";
    if (ftHoursBgOffPeak) ftHoursBgOffPeak.style.display = mode.off_peak ? "" : "none";
    if (ftHoursRing) {
      // No window to measure (unknown policy or timezone): nothing to count down, so
      // the grey ring disappears and the mode colour shows in full.
      const HOURS_C = 50.265; // ring circumference: 2πr with r = 8
      ftHoursRing.setAttribute("stroke-dashoffset",
        String(mode.window ? HOURS_C * mode.windowLeft / mode.window : HOURS_C));
    }
    ftHours.title = (mode.off_peak ? String(ftHours.dataset.offPeak || "") : String(ftHours.dataset.peak || ""))
      .replace("{0}", mode.multiplier != null ? mode.multiplier : "?") + " — " +
      String(ftHours.dataset.left || "{0}").replace("{0}",
        mode.windowLeft >= 60 ? ((mode.windowLeft / 60) | 0) + "h " + (mode.windowLeft % 60) + "m" : mode.windowLeft + "m");
  }
  function askPricingMode(){ try { vscode.postMessage({type:"getPricingMode"}); } catch(e){} }

  function bumpUsage(u){
    var b = u.breakdown || {};
    sess.tokens     += (u.total_tokens || 0);
    sess.completion += (u.completion_tokens || 0);
    sess.cost       += (u.cost_cny || 0);
    sess.cacheHit   += (b.cache_hit_tokens || 0);
    sess.promptTotal += (b.prompt_tokens || 0);
    renderTurn(u.turn_usage || null);
    renderSessionTip();
    // A turn's usage carries the mode but not the window bounds the ring needs,
    // so re-ask for the full record instead of rebuilding a partial one here.
    if (b.pricing && b.pricing.hourly) askPricingMode();
  }

  /* ─── Account balance display ────────────────────────────────────────── */
  var ftBalance = document.getElementById("ft-balance");
  var _balShown = false; // a figure has been on screen at least once
  var _balText  = '';    // its text, so a failed refresh can restore it
  function updateBalance(b){
    if (!ftBalance) return;
    if (b.unsupported){ ftBalance.style.display = "none"; _balShown = false; return; }
    /* A failed refresh is transient: keep the figure that is already on screen
       (dimmed), instead of dropping the pill — one flaky request used to be enough
       to make the balance vanish from the footer. With nothing to keep, stay hidden. */
    if (b.error){
      if (!_balShown) return;
      ftBalance.textContent = _balText; // the click handler wrote "Checking…"
      ftBalance.classList.add("val-stale");
      ftBalance.title = b.error + " — showing the last known value";
      return;
    }
    ftBalance.style.display = "";
    ftBalance.classList.remove("val-stale");
    if (!b.available){
      ftBalance.textContent = "⛔ Account unavailable";
      ftBalance.className = "ft-pill val-unavail";
      ftBalance.title = "Account unavailable, check your API Key";
      _balShown = true;
      _balText  = ftBalance.textContent;
      return;
    }
    var cny = b.balance_cny || 0;
    var low = cny < 5;
    ftBalance.textContent = (low ? "⚠️" : "💰") + fmtCny(cny).replace("¥", "");
    ftBalance.className = "ft-pill " + (low ? "val-low" : "val-ok");
    ftBalance.title = ftBalance.dataset.refresh || "Click to refresh";
    _balShown = true;
    _balText  = ftBalance.textContent;
  }
  if (ftBalance){
    ftBalance.addEventListener("click", function(){
      ftBalance.textContent = "💰 Checking…";
      vscode.postMessage({ type: "balanceRefresh" });
    });
  }

  /* ─── Composer ─────────────────────────────────────────────────────── */
  /* GH-Copilot-style auto-grow: textarea height tracks content, capped at MAX. */
  var INP_MIN = 36, INP_MAX = 200;
  function autosize(){
    /* Reset to min so scrollHeight reflects actual content (not previous height). */
    inp.style.height = INP_MIN + "px";
    var h = Math.min(inp.scrollHeight, INP_MAX);
    if (h < INP_MIN) h = INP_MIN;
    inp.style.height = h + "px";
    /* Show scrollbar only when content exceeds the cap. */
    inp.style.overflowY = (inp.scrollHeight > INP_MAX) ? "auto" : "hidden";
  }
  /* Run once after layout so initial height is correct. */
  setTimeout(autosize, 0);
  /* Re-run on window resize since wrapping changes line count. */
  window.addEventListener("resize", autosize);

  /* ─── #7 Phase 5: slash commands + @ context + history ─── */
  var pop = document.getElementById("pop");
  var popVisible = false, popItems = [], popSel = 0, popKind = "", popTrigStart = 0;
  var SLASH_CMDS = [
    { name: "/explain",  desc: "Explain what the code does",       expand: "Explain the following code in detail — its purpose, key logic, and potential issues:\n\n" },
    { name: "/fix",      desc: "Find and fix bugs",                expand: "Review the following code, find bugs or potential issues, and provide a fixed version:\n\n" },
    { name: "/doc",      desc: "Add documentation / comments",     expand: "Add documentation comments (JSDoc/docstring etc., per language conventions) to the following code:\n\n" },
    { name: "/refactor", desc: "Refactor for clarity/performance", expand: "Refactor the following code to improve readability, modularity, and performance. Explain each change:\n\n" },
    { name: "/context",  desc: "Detailed token breakdown",         expand: "/context" },
    { name: "/compact",  desc: "Summarise conversation history",   expand: "/compact " },
    { name: "/fork",     desc: "Branch this session",              expand: "/fork " },
    { name: "/clear",    desc: "Clear the current session",         expand: "__CLEAR__" },
    { name: "/skills",   desc: "Choose a skill",                    expand: "/skill:" },
  ];
  var SKILLS = [];   // [{ name, desc, hint }] — invoked as /skill:<name>, picked via /skills
  var AT_CMDS = [
    { name: "@file",      desc: "Attach active editor file",      action: "refEditor" },
    { name: "@selection", desc: "Attach selected code in editor", action: "refSelection" },
    { name: "@terminal",  desc: "Attach terminal selection",      action: "refTerminal" },
  ];
  // ── # context references (GitHub Copilot–style) ────────────────────────
  // Each entry is either:
  //   { name:"#file",  desc, ref:"file" }              → opens file picker (reuses fileSearch)
  //   { name:"#xxx",   desc, ref:"xxx" }               → resolveContextRef on extension side
  //   { name:"#yyy:",  desc, ref:"yyy", needsArg:true } → ref with inline argument
  var HASH_REFS = [
    { name: "#file",      desc: "Pick a file from workspace",               ref: "file"                       },
    { name: "#selection", desc: "Current editor selection",                 ref: "selection"                  },
    { name: "#editor",    desc: "Current editor full file",                 ref: "editor"                     },
    { name: "#problems",  desc: "Workspace diagnostics / Problems panel",   ref: "problems"                   },
    { name: "#changes",   desc: "Git unstaged changes (git diff)",          ref: "changes"                    },
    { name: "#terminal",  desc: "Terminal selection",                       ref: "terminal"                   },
    { name: "#discuss",   desc: "Discuss with another session",             local: "discuss"                  },
    { name: "#symbol:",   desc: "Workspace symbol (function/class) + name", ref: "symbol",  needsArg: true    },
    { name: "#fetch:",    desc: "Fetch URL content + link",                 ref: "fetch",   needsArg: true    },
  ];

  // ── @file chips (attached files) ──────────────────────────────────────
  var atChipsEl = document.getElementById("at-chips");
  var attachedFiles = []; // [{ path, content }]
  var liveSelection = null; // { path, content, startLine, endLine, lang } — auto-synced with editor selection
  var _liveDismissedKey = null; // key of the selection the user explicitly dismissed via ×
  var _pendingAttachments = null; // snapshot of chips at send time, used to render in the sent bubble
  var pendingSkill  = null; // { name, hint } — staged skill chip; hint feeds the input placeholder

  function renderChips() {
    /* While a skill chip is staged, the empty input hints at the skill's argument-hint
       (SKILL.md frontmatter) instead of the generic placeholder; removing the chip restores it. */
    if (inp) {
      var ph = (pendingSkill && pendingSkill.hint) ? pendingSkill.hint : _inpPhDefault;
      if (inp.placeholder !== ph) inp.placeholder = ph;
    }
    if (!atChipsEl) return;
    var liveHtml = '';
    if (liveSelection) {
      var lsName = liveSelection.path.replace(/^.*[\\/]/, '');
      var lsLine = (liveSelection.startLine !== undefined && liveSelection.endLine !== undefined)
        ? '<span class="chip-line">:' + liveSelection.startLine + (liveSelection.endLine !== liveSelection.startLine ? '-' + liveSelection.endLine : '') + '</span>'
        : '';
      // Issue #97: external files (outside any workspace folder) are shown
      // with a dimmer style and a tooltip that exposes the absolute path,
      // signalling that they are visible but NOT auto-included in the prompt.
      var extCls = liveSelection.external ? ' chip-external' : '';
      var extTip = liveSelection.external
        ? ('External (outside workspace, not auto-attached): ' + liveSelection.path)
        : liveSelection.path;
      liveHtml = '<span class="chip chip-live'+extCls+'" title="'+escHtml(extTip)+'">' +
        '<span class="codicon codicon-selection chip-ico"></span>' +
        '<span class="chip-name">' + escHtml(lsName) + '</span>' + lsLine +
        '<button class="chip-x chip-x-live" title="Dismiss selection">×</button></span>';
    }
    var html = attachedFiles.map(function(f, i){
      var name = f.path.replace(/^.*[\\/]/, '');
      var isLoading = f.content === null && !f.imageData;
      var lineLabel = (f.startLine !== undefined && f.endLine !== undefined)
        ? '<span class="chip-line">:' + f.startLine + (f.endLine !== f.startLine ? '-' + f.endLine : '') + '</span>'
        : '';
      if (f.isErr) {
        return '<span class="chip chip-err" data-i="'+i+'" title="'+escHtml(f.errText || '')+'">' +
          '<span class="chip-ico">⚠</span>' +
          '<span class="chip-name">' + escHtml(f.path) + '</span>' +
          '<button class="chip-x" data-i="'+i+'" title="Remove">×</button></span>';
      }
      if (f.imageData) {
        return '<span class="chip" data-i="'+i+'" title="'+escHtml(f.path)+'">' +
          '<img class="chip-img" src="'+f.imageData+'" alt=""/>' +
          '<span class="chip-name">' + escHtml(name) + '</span>' + lineLabel +
          '<button class="chip-x" data-i="'+i+'" title="Remove">×</button></span>';
      }
      var icoHtml = isLoading
        ? '<span class="chip-spin chip-ico">⧖</span>'
        : f.isFolder
          ? '<span class="codicon codicon-folder-opened chip-ico"></span>'
          : '<span class="codicon codicon-file-text chip-ico"></span>';
      var trailLabel = f.isFolder ? '<span class="chip-line"> /</span>' : lineLabel;
      return '<span class="chip' + (isLoading ? ' loading' : '') + (f.isFolder ? ' chip-folder' : '') + '" data-i="'+i+'" title="'+escHtml(f.path)+'">' +
        icoHtml +
        '<span class="chip-name">' + escHtml(name) + '</span>' + trailLabel +
        '<button class="chip-x" data-i="'+i+'" title="Remove">×</button></span>';
    }).join('');
    var skillHtml = pendingSkill
      ? '<span class="chip chip-skill" title="Skill"><span class="chip-name">' +
        escHtml('skill:' + pendingSkill.name) + '</span>' +
        '<button class="chip-x chip-x-skill" title="Remove">×</button></span>'
      : '';
    var combined = skillHtml + liveHtml + html;
    if (!combined) { atChipsEl.innerHTML = ""; atChipsEl.style.display = "none"; }
    else { atChipsEl.style.display = "flex"; atChipsEl.innerHTML = combined; }
  }

  function removeChip(i) {
    attachedFiles.splice(i, 1);
    renderChips();
  }

  atChipsEl && atChipsEl.addEventListener("click", function(e){
    var btn = e.target.closest(".chip-x");
    if (!btn) return;
    if (btn.classList.contains("chip-x-skill")) {
      pendingSkill = null; renderChips(); return;
    }
    if (btn.classList.contains("chip-x-live")) {
      if (liveSelection) _liveDismissedKey = liveSelection.path + ':' + liveSelection.startLine + ':' + liveSelection.endLine;
      liveSelection = null; renderChips(); return;
    }
    removeChip(parseInt(btn.getAttribute("data-i"), 10));
  });

  function requestFileContent(path) {
    vscode.postMessage({ type: "fileContent", path: path });
  }

  // Request file list from extension for @-popup
  var _fileSuggestTimer = null;
  function requestFileSuggest(q) {
    clearTimeout(_fileSuggestTimer);
    _fileSuggestTimer = setTimeout(function(){
      vscode.postMessage({ type: "fileSearch", query: q });
    }, 80);
  }

  // Drag-drop files onto input area
  var composerCard = document.getElementById("composer-card");
  if (composerCard) {
    composerCard.addEventListener("dragover", function(e){ e.preventDefault(); composerCard.classList.add("drag-over"); });
    composerCard.addEventListener("dragleave", function(){ composerCard.classList.remove("drag-over"); });
    composerCard.addEventListener("drop", function(e){
      e.preventDefault();
      composerCard.classList.remove("drag-over");
      var items = e.dataTransfer && e.dataTransfer.items;
      if (!items) return;
      for (var i = 0; i < items.length; i++) {
        if (items[i].kind === "string" && items[i].type === "text/plain") {
          items[i].getAsString(function(s){
            // VS Code Explorer drag gives the file path as text
            var p = s.trim().replace(/\\/g, '/');
            if (p && !attachedFiles.some(function(f){ return f.path === p; })) {
              requestFileContent(p);
            }
          });
        }
      }
    });
  }

  function showPop(items, kind, trigStart){
    popItems = items; popSel = 0; popKind = kind; popTrigStart = trigStart;
    if (!items.length){ hidePop(); return; }
    var html = "";
    for (var i = 0; i < items.length; i++){
      html += "<div class=\"popi" + (i === 0 ? " sel" : "") + "\" data-i=\"" + i + "\">" +
        "<span class=\"popn\">" + items[i].name + "</span>" +
        "<span class=\"popd\">" + items[i].desc + "</span></div>";
    }
    pop.innerHTML = html;
    pop.style.display = "block";
    popVisible = true;
  }
  function hidePop(){ if (popVisible){ pop.style.display = "none"; popVisible = false; popItems = []; } popKind = ""; popTrigStart = 0; }
  function movePop(d){
    popSel = (popSel + d + popItems.length) % popItems.length;
    var nodes = pop.querySelectorAll(".popi");
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.toggle("sel", i === popSel);
  }
  function applyPop(){
    if (!popItems[popSel]) return;
    var it = popItems[popSel];
    if (popKind === "slash"){
      if (it.expand === "__CLEAR__"){ hidePop(); inp.value = ""; cbt && cbt.click(); return; }
      // Skills: stage a chip (skill:<name>), let the user keep typing the question.
      if (it._skill) {
        var before = inp.value.slice(0, popTrigStart);
        var after  = inp.value.slice(popTrigStart).replace(/^\S*\s?/, "");
        inp.value  = before + after;
        autosize();
        hidePop();
        pendingSkill = { name: it._skillName || it.name.replace(/^\/skill:/, ""), hint: it.hint || "" };
        renderChips();
        setTimeout(function(){ inp.focus(); inp.setSelectionRange(before.length, before.length); }, 0);
        return;
      }
      // Replace "/xyz..." prefix at popTrigStart with the expansion text
      var before = inp.value.slice(0, popTrigStart);
      // Skip the trigger word (slash + non-space chars)
      var after = inp.value.slice(popTrigStart).replace(/^\S*\s?/, "");
      inp.value = before + it.expand + after;
      // Cursor after expansion text
      var pos = before.length + it.expand.length;
      autosize();
      if (it.expand === "/skill:") {
        // "/skills" only inserts the /skill: prefix: reopen the popup with the skill list.
        hidePop();
        setTimeout(function(){ inp.focus(); inp.setSelectionRange(pos, pos); detectTrigger(); }, 0);
        return;
      }
      setTimeout(function(){ inp.focus(); inp.setSelectionRange(pos, pos); }, 0);
    } else if (popKind === "at"){
      // Remove the @-token
      var b2 = inp.value.slice(0, popTrigStart);
      var a2 = inp.value.slice(popTrigStart).replace(/^\S*\s?/, "");
      inp.value = b2 + a2;
      autosize();
      if (it.filePath) {
        // File attach — request content, add chip
        var fp = it.filePath;
        if (!attachedFiles.some(function(f){ return f.path === fp; })) {
          attachedFiles.push({ path: fp, content: null }); // placeholder
          renderChips();
          requestFileContent(fp);
        }
      } else if (it.action === "refEditor") {
        vscode.postMessage({ type: "resolveContextRef", refType: "editor" });
      } else if (it.action === "refSelection") {
        vscode.postMessage({ type: "resolveContextRef", refType: "selection" });
      } else if (it.action === "refTerminal") {
        vscode.postMessage({ type: "resolveContextRef", refType: "terminal" });
      }
      setTimeout(function(){ inp.focus(); inp.setSelectionRange(b2.length, b2.length); }, 0);
    } else if (popKind === "hash"){
      // # context refs. The full token (e.g. "#symbol:Foo") starts at popTrigStart.
      var fullToken = inp.value.slice(popTrigStart).match(/^\S*/);
      fullToken = fullToken ? fullToken[0] : "";
      var bh = inp.value.slice(0, popTrigStart);
      var ah = inp.value.slice(popTrigStart + fullToken.length).replace(/^\s?/, "");
      // File picker branch: if user picked a concrete file suggestion (it.filePath is set)
      if (it.filePath) {
        inp.value = bh + ah; autosize();
        var fph = it.filePath;
        if (!attachedFiles.some(function(f){ return f.path === fph; })) {
          attachedFiles.push({ path: fph, content: null });
          renderChips();
          requestFileContent(fph);
        }
        setTimeout(function(){ inp.focus(); inp.setSelectionRange(bh.length, bh.length); }, 0);
        hidePop();
        return;
      }
      var ref = it.ref;
      // #discuss is a local action: it opens the session picker instead of inserting a chip.
      if (it.local === "discuss") {
        // The text stays in the composer until a peer is chosen: a refusal (no peers, no session)
        // must not destroy what the user typed. The subject is a collapsed copy for the field.
        var dpSubject = (bh + " " + ah).replace(/\s+/g, " ").trim();
        inp.value = bh + ah;
        autosize();
        hidePop();
        vscode.postMessage({ type: "discussList", subject: dpSubject });
        return;
      }
      // #file → open VS Code native file picker via extension host.
      // Result comes back as a 'filePickerResult' message.
      if (ref === "file") {
        inp.value = bh + ah; // remove the #file token from input
        autosize();
        hidePop();
        vscode.postMessage({ type: 'openFilePicker' });
        return;
      }
      // Refs that need an inline argument: leave the prefix in the input so user can type it
      if (it.needsArg) {
        var prefix = "#" + ref + ":";
        // Preserve whatever the user already typed after the colon, if any
        var existing = fullToken.startsWith(prefix) ? fullToken.slice(prefix.length) : "";
        inp.value = bh + prefix + existing + (ah ? (ah.startsWith(" ") ? ah : " " + ah) : "");
        var pos = bh.length + prefix.length + existing.length;
        autosize();
        setTimeout(function(){ inp.focus(); inp.setSelectionRange(pos, pos); }, 0);
        hidePop();
        return;
      }
      // Argument-less refs: resolve immediately on the extension side.
      inp.value = bh + ah; autosize();
      vscode.postMessage({ type: "resolveContextRef", refType: ref });
      setTimeout(function(){ inp.focus(); inp.setSelectionRange(bh.length, bh.length); }, 0);
    }
    hidePop();
  }
  pop.addEventListener("click", function(e){
    var it = e.target.closest(".popi"); if (!it) return;
    popSel = parseInt(it.getAttribute("data-i"), 10) || 0;
    applyPop();
  });

  function detectTrigger(){
    var v = inp.value;
    var caret = inp.selectionStart || 0;
    // Look backward from caret for nearest whitespace boundary
    var i = caret - 1;
    while (i >= 0 && !/\s/.test(v[i])) i--;
    var start = i + 1;
    var token = v.slice(start, caret);
    if (!token) { hidePop(); return; }
    if (token[0] === "/"){
      var q = token.slice(1).toLowerCase();
      if (q.indexOf("skill:") === 0){
        var sq = q.slice(6);
        var skMatches = SKILLS.filter(function(sk){ return sk.name.toLowerCase().startsWith(sq); })
          .map(function(sk){
            return { name: "/skill:" + sk.name, desc: sk.desc, hint: sk.hint, _skill: true, _skillName: sk.name };
          });
        showPop(skMatches, "slash", start);
        return;
      }
      var matches = SLASH_CMDS.filter(function(c){ return c.name.slice(1).toLowerCase().startsWith(q); });
      showPop(matches, "slash", start);
    } else if (token[0] === "@"){
      var q2 = token.slice(1).toLowerCase();
      // If query looks like a file path fragment (contains / . or alphanums), do file search
      if (q2.length > 0) {
        requestFileSuggest(q2);
        // Show built-in @cmds while waiting for file results
        var m2 = AT_CMDS.filter(function(c){ return c.name.slice(1).startsWith(q2); });
        showPop(m2, "at", start);
      } else {
        var m3 = AT_CMDS.slice();
        showPop(m3, "at", start);
      }
    } else if (token[0] === "#"){
      // GitHub Copilot–style context-reference picker.
      var rest = token.slice(1);
      // If the user is in the middle of an argumented ref like "#symbol:Foo",
      // do not re-open the picker — they're typing the argument.
      if (rest.indexOf(":") !== -1) { hidePop(); return; }
      var q4 = rest.toLowerCase();
      var matches = HASH_REFS.filter(function(c){
        var n = c.name.slice(1).replace(/:$/, "");
        return n.startsWith(q4);
      });
      // When the user types "#somepath", also fall back to file-suggest
      // (mirrors @ behaviour so "#" can quickly attach files too).
      if (q4.length > 0) requestFileSuggest(q4);
      if (matches.length) {
        showPop(matches, "hash", start);
      } else if (q4.length > 0) {
        // No built-in matches but file search is in flight — preserve kind/start
        // so fileSearchResults can populate the popup when it arrives.
        // Explicitly clear stale items and hide the popup visually to avoid
        // showing stale suggestions that no longer match the current token.
        if (popVisible) { pop.style.display = "none"; popVisible = false; }
        popItems = [];
        popKind = "hash"; popTrigStart = start;
      } else {
        showPop(matches, "hash", start);
      }
    } else { hidePop(); }
  }

  /* ─── History recall state ─── */
  var histIdx = -1;     /* cursor into the user bubbles; out of range means "editing a draft" */
  var histDraft = "";   /* text that was in the input before the history walk began */
  var histAlt = false;  /* an Alt walk is in progress (typing turns the text back into a draft) */
  /* The prompt history is read from the user bubbles currently in the feed — no second copy to
     keep in sync with compaction, edits or session switches. */
  function histPrompts(){
    var out = [];
    var nodes = msgs.querySelectorAll(".msgU .msgU-body");
    for (var i = 0; i < nodes.length; i++){
      var t = String(nodes[i].textContent || "").trim();
      if (t && out[out.length - 1] !== t) out.push(t);
    }
    return out;
  }

  var DC_VERBS = [
    'Reasoning…','Synthesizing…','Cogitating…','Deliberating…','Computing…',
    'Inferring…','Distilling…','Modeling…','Weaving…','Decoding…',
    'Manifesting…','Orchestrating…','Ruminating…','Pondering…','Crafting…',
    'Assembling…','Percolating…','Ideating…','Transmuting…','Conjuring…'
  ];

  /* preserveTimerMap: pass true when hiding the spinner due to a session switch.
     Keeps _sessionTimerMap[_busySessionId] and _busySessionId intact so that
     the eventual replyEnd/stopped (which may fire while a different session is
     active) can still delete the correct map entry. */
  function setBusy(on, preserveTimerMap){
    busy = !!on;
    if (!busy) {
      if (!preserveTimerMap) {
        if (_busySessionId !== null) delete _sessionTimerMap[_busySessionId];
        _busySessionId = null;
      }
      _stopping = false; _busyStartTs = 0; _curPhase = ""; _curTool = ""; _verbTick = 0; _stopElapsedTimer();
      if (_dcSpinner && _dcSpinner.parentNode) { _dcSpinner.parentNode.removeChild(_dcSpinner); }
      _dcSpinner = null;
    } else if (!_busyStartTs) {
      _busyStartTs = Date.now();
      _busySessionId = activeSessionId;
      if (_busySessionId) _sessionTimerMap[_busySessionId] = _busyStartTs;
      _startElapsedTimer();
      var _sp = document.createElement("div");
      _sp.className = "dc-spinner";
      _sp.innerHTML =
        "<span class=\"dc-spinner-dot\"></span>" +
        "<span class=\"dc-spinner-text\">" + DC_VERBS[Math.floor(Math.random() * DC_VERBS.length)] + "</span>" +
        "<span class=\"dc-spinner-time\">0s</span>";
      msgs.appendChild(_sp);
      _dcSpinner = _sp;
    }
    sbtn.classList.toggle("stop", busy);
    sbtn.classList.toggle("stopping", _stopping);
    sbtn.textContent = busy ? "⏹" : "↑";
    sbtn.title = _stopping ? "Stopping…" : (busy ? "Stop (Esc)" : "Send");
    sbtn.disabled = _stopping;
    if (dot) dot.className = "dot" + (busy ? " warn" : "");
    var pb = document.getElementById("prog");
    if (pb) pb.classList.toggle("on", busy);
    _renderStatus();
  }

  /* Issue #58: phase + elapsed indicator */
  var _stopping = false, _busyStartTs = 0, _elapsedTimer = null, _curPhase = "", _curTool = "", _dcSpinner = null, _verbTick = 0, _busySessionId = null;
  /* Per-session timer map: preserves each session's busy start timestamp across switches. */
  var _sessionTimerMap = {};
  var _phaseLabels = {
    thinking: "Thinking",
    streaming: "Streaming",
    waiting_first_token: "Waiting first token",
    tool_running: "Running tool",
    compacting: "Compacting"
  };
  function _fmtElapsed(ms){
    var s = Math.floor(ms/1000); var m = Math.floor(s/60); s = s%60;
    return (m<10?"0":"")+m+":"+(s<10?"0":"")+s;
  }
  function _renderStatus(){
    if (!_dcSpinner) return;
    _dcSpinner.classList.toggle("stopping", _stopping);
    var textEl = _dcSpinner.querySelector('.dc-spinner-text');
    if (_stopping) { if (textEl) textEl.textContent = 'Stopping…'; return; }
    var timeEl = _dcSpinner.querySelector('.dc-spinner-time');
    if (timeEl && _busyStartTs) {
      var elapsed = Math.floor((Date.now() - _busyStartTs) / 1000);
      var m = Math.floor(elapsed / 60), s = elapsed % 60;
      timeEl.textContent = m > 0 ? m + 'm' + s + 's' : s + 's';
    }
    _verbTick++;
    if (textEl) {
      // Cycle verbs every ~10s: display 8s, fade out at tick 8, swap at tick 0.
      // With a 1Hz tick: mod-10 gives 1s fade-out + 1s fade-in = 2s visible transition.
      var mod = _verbTick % 10;
      if (mod === 8) {
        textEl.classList.add('fade-out');
      } else if (mod === 0) {
        textEl.textContent = DC_VERBS[Math.floor(Math.random() * DC_VERBS.length)];
        textEl.classList.remove('fade-out');
      }
    }
    ascroll();
  }
  function _startElapsedTimer(){
    _stopElapsedTimer();
    _elapsedTimer = setInterval(_renderStatus, 1000);
  }
  function _stopElapsedTimer(){
    if (_elapsedTimer) { clearInterval(_elapsedTimer); _elapsedTimer = null; }
  }
  function showCursor(){ /* disabled: blinking cursor removed for cleaner UI */ }
  function hideCursor(){
    /* Cleanup any leftover cursors from older sessions */
    var olds = msgs.querySelectorAll(".tcur");
    for (var i=0; i<olds.length; i++) olds[i].parentNode && olds[i].parentNode.removeChild(olds[i]);
  }
  function doSend(){
    if (_stopping) return;
    if (busy){ vscode.postMessage({type:"stop"}); return; }
    var t = inp.value.trim();
    if (!t) return;
    // Pre-resolve any inline #<ref>:<arg> tokens (e.g. #symbol:Foo, #fetch:URL)
    // that the user did NOT commit with a trailing space. We strip them from
    // the visible text and forward them via `pendingRefs` so the extension
    // can resolve them BEFORE invoking the agent loop (race-free).
    // Trailing punctuation like `.`, `,`, `)`, `]`, `;`, `:` etc. is almost
    // always sentence punctuation, not part of a symbol/URL, so we trim it
    // from the captured value (mirrors URL auto-linker behavior).
    function _trimRefTrail(s){ return String(s).replace(/[.,;:!?)\]}>]+$/, ''); }
    var _pendingRefs = [];
    t = t.replace(/(^|\s)#(symbol|fetch):(\S+)/g, function(_, lead, ref, val){
      var clean = _trimRefTrail(val);
      if (!clean) return _;
      _pendingRefs.push({ refType: ref, value: clean });
      // Preserve any trailing punctuation as visible text after the ref is dropped.
      var trail = val.slice(clean.length);
      return (lead || "") + trail;
    }).trim();
    // Allow ref-only sends: when the user typed nothing but a #symbol:/#fetch:
    // token, dispatching the ref alone is the obvious intent. The same goes for a
    // staged skill chip with no question. Abort only when nothing at all is there.
    if (!t && !(_pendingRefs && _pendingRefs.length) && !pendingSkill) return;
    /* Push to history (dedupe consecutive duplicates); skip when text is empty. */
    histIdx = -1;
    histAlt = false;
    hidePop();
    /* User bubble is now echoed by the provider via 'userEcho' so that the
       message survives session switches (replayed from the run's event log). */
    inp.value = ""; autosize();
    var toSend = { type:"send", text:t };
    var _allAtt = [];
    // Only forward the live selection as an attachment when it carries actual
    // selected content. Bare "file-open" chips are visual markers only; the
    // active editor's context is provided by the backend via the standard
    // attachment-block path so we avoid sending an "(empty)" placeholder.
    // Issue #97: external files (outside any workspace folder) are visible
    // via the chip but must NOT auto-leak into the prompt. The user must
    // explicitly attach them via right-click / #file picker if desired.
    if (liveSelection && liveSelection.content && !liveSelection.external) _allAtt.push(liveSelection);
    _allAtt = _allAtt.concat(attachedFiles.filter(function(f){ return !f.isErr && (f.content !== null || !!f.imageData); }));
    if (_allAtt.length) { toSend.attachments = _allAtt; }
    if (_pendingRefs && _pendingRefs.length) { toSend.pendingRefs = _pendingRefs; }
    // Snapshot visible chips so we can render them in the sent message bubble
    var _snapAtt = [];
    if (liveSelection) _snapAtt.push(liveSelection);
    _snapAtt = _snapAtt.concat(attachedFiles.filter(function(f){ return !f.isErr; }));
    _pendingAttachments = _snapAtt.length ? _snapAtt : null;
    if (pendingSkill) {
      // Only send the skill name — provider.js reads the full content from disk.
      toSend.skillName = pendingSkill.name;
      pendingSkill = null;
    }
    _liveDismissedKey = null; liveSelection = null; attachedFiles = []; renderChips();
    vscode.postMessage(toSend);
  }
  function resetChat(){
    /* Everything in #main is transcript except the three static nodes: the welcome
       panel, the thinking box and the jump button. Clearing by class list missed
       the sys-notice cards, so each session load stacked another copy of every
       compaction card on top of the ones already rendered. */
    var keep = [es, thk, jumpBtn];
    for (var tk = 0; tk < _approvalTickers.length; tk++) clearInterval(_approvalTickers[tk]);
    _approvalTickers = [];
    for (var k = msgs.children.length - 1; k >= 0; k--){
      var node = msgs.children[k];
      if (keep.indexOf(node) === -1) node.remove();
    }
    if (es) es.style.display = "block";
    sess = { tokens:0, completion:0, cost:0, cacheHit:0, promptTotal:0, turns:0 };
    renderTurn(null);
    renderSessionTip();
    renderPlan([]);
    curBubble = null; cur = null; curText = ""; curThk = null; toolMap = new Map(); _userMsgCount = 0; _editPendingIdx = -1;
  }
  // Detect "#<ref>:<arg>" tokens that have been explicitly committed by the
  // user. We commit when:
  //   • the token is followed by whitespace (space, tab, or newline), AND
  //   • the caret is NOT inside the token (i.e. user moved past it / pasted).
  // Otherwise leave the token alone — `doSend()` still has a fallback that
  // strips uncommitted tokens at send time, so nothing is lost.
  function commitHashRefArgs(){
    var v = inp.value;
    var caret = inp.selectionStart || 0;
    // Match each token plus the single whitespace char that follows.
    var re = /(^|\s)#(symbol|fetch):(\S+?)(\s)/g;
    var m, replaced = false;
    var ranges = []; // {start,end} of segments to drop
    while ((m = re.exec(v)) !== null) {
      var tokStart = m.index + (m[1] ? m[1].length : 0);
      var tokEnd   = m.index + m[0].length; // includes the trailing terminator
      // Skip if the caret is still inside this token — the user is typing.
      if (caret > tokStart && caret <= tokEnd) continue;
      // Strip trailing sentence punctuation from the captured value so
      // `#fetch:https://example.com.` doesn't send a URL ending in a dot.
      var rawVal = m[3];
      var cleanVal = rawVal.replace(/[.,;:!?)\]}>]+$/, '');
      if (!cleanVal) continue;
      vscode.postMessage({ type: "resolveContextRef", refType: m[2], value: cleanVal });
      ranges.push({ start: tokStart, end: tokEnd, lead: m[1] || "", keepTrail: rawVal.slice(cleanVal.length) });
      replaced = true;
    }
    if (replaced) {
      // Apply removals from the end so earlier offsets stay valid.
      var out = v;
      for (var i = ranges.length - 1; i >= 0; i--) {
        var r = ranges[i];
        // Keep the leading whitespace + any trailing punctuation we stripped
        // from the value, drop the ref token itself.
        out = out.slice(0, r.start) + (r.keepTrail || "") + out.slice(r.end);
      }
      inp.value = out;
      var newPos = Math.min(out.length, caret);
      try { inp.setSelectionRange(newPos, newPos); } catch (_e) {}
      autosize();
    }
  }
  inp.addEventListener("input", function(){
    /* Typing during an Alt walk turns the edited text into a draft. The plain ring keeps its
       cursor across clearing — that is how clear-then-Up walks back through the stack. */
    if (histAlt){
      histAlt = false;
      histIdx = -1;
    }
    autosize(); detectTrigger(); commitHashRefArgs();
  });
  inp.addEventListener("blur", function(){ setTimeout(hidePop, 150); });
  /* Switching back to the chat tab or another window leaves the document with body as the
     active element, swallowing the first keystrokes; give the caret back to the composer. */
  function refocusComposer(){
    var ae = document.activeElement;
    if (ae === document.body || ae === document.documentElement) {
      try { inp.focus(); } catch (_) {}
    }
  }
  window.addEventListener("focus", refocusComposer);
  document.addEventListener("visibilitychange", function(){
    if (document.visibilityState === "visible") refocusComposer();
  });
  inp.addEventListener("keydown", function(e){
    /* ── History recall: Alt+ArrowUp / Alt+ArrowDown walk the whole prompt history from any
          caret position and even with the popover open (the walk closes it); a step past the
          newest entry restores the draft. Alt, not Ctrl: Ctrl+Shift+arrows extend the selection
          in a textarea. ── */
    if (e.altKey && !e.ctrlKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")){
      var alist = histPrompts();
      if (alist.length === 0) return;
      if (histIdx < 0 || histIdx > alist.length) histIdx = alist.length;
      /* A walk already in progress — an Alt one, or a plain recall the user has not edited. */
      var hbrowsing = histIdx < alist.length && (histAlt || inp.value === alist[histIdx]);
      /* Down in a draft has nowhere to go. Without this the stale draft from the previous walk
         would overwrite whatever the user has typed since. */
      if (e.key === "ArrowDown" && !hbrowsing) return;
      e.preventDefault();
      hidePop();
      if (!hbrowsing){
        histDraft = inp.value;
        histIdx = alist.length - 1;
        histAlt = true;
      } else if (e.key === "ArrowUp"){
        histAlt = true;
        if (histIdx > 0) histIdx--;
      } else {
        histIdx++;
      }
      if (histIdx >= alist.length){
        histIdx = alist.length;
        histAlt = false;
        inp.value = histDraft;
      } else {
        inp.value = alist[histIdx];
      }
      autosize();
      setTimeout(function(){ inp.setSelectionRange(inp.value.length, inp.value.length); }, 0);
      return;
    }
    /* ── #7 Phase 5: popover navigation ── */
    if (popVisible){
      if (e.key === "ArrowDown"){ e.preventDefault(); movePop(1); return; }
      if (e.key === "ArrowUp")  { e.preventDefault(); movePop(-1); return; }
      if (e.key === "Tab" || (e.key === "Enter" && !e.isComposing)){
        e.preventDefault(); applyPop(); return;
      }
      if (e.key === "Escape"){ e.preventDefault(); hidePop(); return; }
    }
    /* ── Plain arrows recall history only when the input is empty ── */
    if (!popVisible && (e.key === "ArrowUp" || e.key === "ArrowDown") && inp.value === ""){
      var plist = histPrompts();
      if (plist.length === 0) return;
      e.preventDefault();
      histAlt = false;
      histDraft = "";
      if (histIdx < 0 || histIdx > plist.length) histIdx = plist.length;
      if (e.key === "ArrowUp"){
        histIdx = histIdx <= 0 ? plist.length - 1 : histIdx - 1;
      } else {
        histIdx = histIdx >= plist.length - 1 ? 0 : histIdx + 1;
      }
      inp.value = plist[histIdx];
      autosize();
      // Move cursor to end on next tick
      setTimeout(function(){ inp.setSelectionRange(inp.value.length, inp.value.length); }, 0);
      return;
    }
    /* ── Ctrl/Cmd+K → clear chat ── */
    if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")){
      e.preventDefault();
      cbt && cbt.click();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing){ e.preventDefault(); doSend(); }
    else if (e.key === "Escape" && busy){ e.preventDefault(); _stopping = true; if (_dcSpinner) _dcSpinner.classList.add("stopping"); vscode.postMessage({type:"stop"}); }
  });
  sbtn.addEventListener("click", doSend);
  modelBtn && modelBtn.addEventListener("click", function(e){
    e.stopPropagation();
    _modelOpen ? closeModelDrop() : openModelDrop();
  });
  modelDrop && modelDrop.addEventListener("click", function(e){
    var opt = e.target.closest(".mo"); if (!opt) return;
    var model = opt.dataset.model;
    setModelUI(model);
    vscode.postMessage({type:"setModel", model: model});
    closeModelDrop();
  });
  iModeBtn && iModeBtn.addEventListener("click", function(e){
    e.stopPropagation();
    var next = _curIMode === "agent" ? "plan" : "agent";
    setIModeUI(next);
    vscode.postMessage({type:"setInteractionMode", mode: next});
  });
  fastThinkingBtn && fastThinkingBtn.addEventListener("click", function(e){
    e.stopPropagation();
    setFastThinkingUI(!_fastThinking);
    vscode.postMessage({type:"setFastThinking", value: _fastThinking});
  });
  notifyBtn && notifyBtn.addEventListener("click", function(e){
    e.stopPropagation();
    setNotifyUI(!_notifyTurnEnd);
    vscode.postMessage({type:"setNotifyOnTurnEnd", value: _notifyTurnEnd});
  });
  /* Short notification sounds live in media/sounds and are played here, by the chat webview
     (Chromium inside VS Code — no child process). Chromium refuses audible play() until the
     page gets a user gesture (SOUND_AUTOPLAY logged NotAllowedError without one), so the first
     click/keypress primes the three Audio objects; if the browser ever refuses a later play()
     the flag flips back and the next gesture primes them again. */
  var _snd = {};
  var _needPrime = true;
  function _soundUrl(kind){
    var attr = kind === "warn" ? "data-snd-warn" : kind === "failed" ? "data-snd-failed" : "data-snd-done";
    try { return document.body.getAttribute(attr) || ""; } catch(e){ return ""; }
  }
  function _getAudio(kind){
    if (!_snd[kind]) {
      var u = _soundUrl(kind);
      if (!u) return null;
      try { _snd[kind] = new Audio(u); _snd[kind].preload = "auto"; } catch(e){ return null; }
    }
    return _snd[kind];
  }
  function _soundFailed(kind, err){
    var name = String(err && err.name || err || "");
    if (name === "NotAllowedError" || name === "SecurityError") _needPrime = true;
    try { vscode.postMessage({type:"soundFailed", kind: kind, error: name}); } catch(e){}
  }
  function playSound(kind){
    var k = kind === "warn" ? "warn" : kind === "failed" ? "failed" : "done";
    var a = _getAudio(k);
    if (!a) return false;
    try {
      a.currentTime = 0;
      var p = a.play();
      if (p && p.catch) p.catch(function(err){ _soundFailed(k, err); });
    } catch(err){ _soundFailed(k, err); return false; }
    return true;
  }
  function _primeSounds(){
    ["done", "warn", "failed"].forEach(function(k){
      var a = _getAudio(k);
      if (!a) return;
      var v = a.volume;
      try {
        a.volume = 0;
        var restore = function(){ try { a.pause(); a.currentTime = 0; } catch(e){} try { a.volume = v; } catch(e){} };
        var p = a.play();
        if (p && p.then) p.then(restore).catch(function(){ try { a.volume = v; } catch(e){} });
        else restore();
      } catch(e){ try { a.volume = v; } catch(e){} }
    });
  }
  function onSoundGesture(){
    if (!_needPrime) return;
    _needPrime = false;
    _primeSounds();
  }
  document.addEventListener("pointerdown", onSoundGesture, true);
  document.addEventListener("keydown", onSoundGesture, true);
  /* document.hidden is true when the VS Code window is minimised and stays false when focus
     merely moved to another window: the extension picks a toast or only a sound from this. */
  function reportViewVisibility(){
    try { vscode.postMessage({type:"viewVisibility", hidden: !!document.hidden, state: String(document.visibilityState || "")}); } catch(e){}
  }
  document.addEventListener("visibilitychange", reportViewVisibility);
  reportViewVisibility();
  modeBtn && modeBtn.addEventListener("click", function(e){
    e.stopPropagation();
    _modeOpen ? closeModeDrop() : openModeDrop();
  });
  modeDrop && modeDrop.addEventListener("click", function(e){
    var opt = e.target.closest(".mo"); if (!opt) return;
    var mode = opt.dataset.mode;
    setModeUI(mode);
    vscode.postMessage({type:"setMode", mode: mode});
    closeModeDrop();
  });
  document.addEventListener("click", function(e){
    if (modelPicker && !modelPicker.contains(e.target)) closeModelDrop();
    if (modePicker && !modePicker.contains(e.target)) closeModeDrop();
  });
  /* ── Settings Modal state ── */
  var _stgOpen = false;
  var _stgDsKeySet = false;
  var _stgOrigBaseUrl = '';
  var _stgOrigProvider = 'deepseek';
  var _stgOrigWsProvider = 'auto';
  var _stgTestTimers = {};

  var stgOverlay   = document.getElementById('settings-overlay');
  var stgProvider  = document.getElementById('s-provider');
  var stgDsKey     = document.getElementById('s-ds-key');
  var stgDsEye     = document.getElementById('s-ds-key-eye');
  var stgDsTest    = document.getElementById('s-ds-test');
  var stgDsResult  = document.getElementById('s-ds-result');
  var stgDsLink    = document.getElementById('s-ds-link');
  var stgBaseUrl   = document.getElementById('s-base-url');
  var stgBaseReset = document.getElementById('s-base-url-reset');
  var stgWsProvider = document.getElementById('s-ws-provider');
  var stgDirtyBar  = document.getElementById('s-dirty-bar');
  var stgDiscard   = document.getElementById('s-discard');
  var stgCancelBtn = document.getElementById('settingsCancelBtn');
  var stgSaveBtn   = document.getElementById('settingsSaveBtn');
  var stgCloseBtn  = document.getElementById('settingsCloseBtn');

  function _stgIsDirty(){
    return (stgDsKey && stgDsKey.value !== '') ||
           (stgBaseUrl && stgBaseUrl.value !== _stgOrigBaseUrl) ||
           (stgProvider && stgProvider.value !== _stgOrigProvider) ||
           (stgWsProvider && stgWsProvider.value !== _stgOrigWsProvider);
  }
  function _stgUpdateDirtyBar(){
    if (stgDirtyBar) stgDirtyBar.style.display = _stgIsDirty() ? 'flex' : 'none';
  }
  function _stgSetResult(el, timer, state, text){
    if (!el) return;
    clearTimeout(_stgTestTimers[timer]);
    el.className = 'settings-test-result ' + (state || '');
    el.textContent = text || '';
    if (state === 'ok' || state === 'err'){
      _stgTestTimers[timer] = setTimeout(function(){
        el.style.opacity = '0';
        setTimeout(function(){ el.textContent = ''; el.style.opacity = ''; el.className = 'settings-test-result'; }, 400);
      }, 5000);
    }
  }

  function openSettingsModal(){
    if (_stgOpen) return;
    _stgOpen = true;
    if (stgOverlay) stgOverlay.style.display = 'flex';
    if (stgDsKey) stgDsKey.value = '';
    if (stgBaseUrl) stgBaseUrl.value = '';
    _stgOrigBaseUrl = '';
    _stgOrigProvider = 'deepseek';
    _stgOrigWsProvider = 'auto';
    _stgDsKeySet = false;
    if (stgDirtyBar) stgDirtyBar.style.display = 'none';
    _stgSetResult(stgDsResult, 'ds', '', '');
    vscode.postMessage({ type: 'openApiSettings' });
    setTimeout(function(){ if (stgDsKey) stgDsKey.focus(); }, 80);
    document.addEventListener('keydown', _stgEscHandler);
  }
  function closeSettingsModal(force){
    if (!_stgOpen) return;
    if (!force && _stgIsDirty()){
      if (stgDirtyBar) stgDirtyBar.style.display = 'flex';
      return;
    }
    _stgOpen = false;
    if (stgOverlay) stgOverlay.style.display = 'none';
    document.removeEventListener('keydown', _stgEscHandler);
  }
  function _stgEscHandler(e){
    if (e.key === 'Escape') { e.preventDefault(); closeSettingsModal(false); }
  }

  stgOverlay && stgOverlay.addEventListener('click', function(e){
    if (e.target === stgOverlay) closeSettingsModal(false);
  });
  stgCloseBtn  && stgCloseBtn.addEventListener('click',  function(){ closeSettingsModal(false); });
  stgCancelBtn && stgCancelBtn.addEventListener('click', function(){ closeSettingsModal(true); });
  stgDiscard   && stgDiscard.addEventListener('click',   function(){
    if (stgDsKey) stgDsKey.value = '';
    if (stgBaseUrl) stgBaseUrl.value = _stgOrigBaseUrl;
    if (stgProvider) stgProvider.value = _stgOrigProvider;
    if (stgWsProvider) stgWsProvider.value = _stgOrigWsProvider;
    closeSettingsModal(true);
  });
  stgDsKey  && stgDsKey.addEventListener('input',  _stgUpdateDirtyBar);
  stgBaseUrl && stgBaseUrl.addEventListener('input', _stgUpdateDirtyBar);
  stgWsProvider && stgWsProvider.addEventListener('change', _stgUpdateDirtyBar);
  stgProvider && stgProvider.addEventListener('change', function(){
    var p = stgProvider.value;
    var defaultUrl = PROVIDER_URLS[p] || '';
    if (stgBaseUrl) stgBaseUrl.value = defaultUrl;
    var link = PROVIDER_KEY_LINKS[p];
    if (stgDsLink) {
      if (link) {
        stgDsLink.style.display = '';
        stgDsLink.textContent = '\u2197 ' + link.replace(/^https?:\/\//, '');
      } else {
        stgDsLink.style.display = 'none';
      }
    }
    _stgUpdateDirtyBar();
  });
  stgDsEye && stgDsEye.addEventListener('click', function(){
    if (!stgDsKey) return;
    stgDsKey.type = stgDsKey.type === 'password' ? 'text' : 'password';
  });
  stgBaseReset && stgBaseReset.addEventListener('click', function(){
    if (stgBaseUrl) {
      var p = stgProvider ? stgProvider.value : 'deepseek';
      stgBaseUrl.value = PROVIDER_URLS[p] || 'https://api.deepseek.com';
      _stgUpdateDirtyBar();
    }
  });
  stgDsLink && stgDsLink.addEventListener('click', function(e){
    e.preventDefault();
    var p = stgProvider ? stgProvider.value : 'deepseek';
    var url = PROVIDER_KEY_LINKS[p] || 'https://platform.deepseek.com/api_keys';
    vscode.postMessage({ type: 'openExternal', url: url });
  });
  stgDsTest && stgDsTest.addEventListener('click', function(){
    var key = stgDsKey ? stgDsKey.value.trim() : '';
    var url = stgBaseUrl ? stgBaseUrl.value.trim() : '';
    var provider = stgProvider ? stgProvider.value : 'deepseek';
    _stgSetResult(stgDsResult, 'ds', 'pending', '⟳ Testing...');
    if (stgDsTest) stgDsTest.disabled = true;
    vscode.postMessage({ type: 'testApiKey', which: 'ds', key: key || null, baseUrl: url || null, provider: provider });
  });
  stgSaveBtn && stgSaveBtn.addEventListener('click', function(){
    var dsKey      = stgDsKey     ? stgDsKey.value.trim()     : null;
    var baseUrl    = stgBaseUrl   ? stgBaseUrl.value.trim()   : null;
    var provider   = stgProvider  ? stgProvider.value         : 'deepseek';
    var wsProvider = stgWsProvider ? stgWsProvider.value : 'auto';
    vscode.postMessage({
      type: 'saveApiSettings',
      dsKey:          dsKey   || null,
      baseUrl:        baseUrl !== null ? baseUrl : _stgOrigBaseUrl,
      provider:       provider,
      webSearchProvider: wsProvider,
      model:          getSelectedModel(),
    });
    switchToProvider(provider);
    closeSettingsModal(true);
  });

  settingsBtn.addEventListener("click", function(){ openSettingsModal(); });
  cbt.addEventListener("click", function(){
    resetChat();
    vscode.postMessage({type:"clear"});
  });

  /* ─── Message handler ──────────────────────────────────────────────── */
  window.addEventListener("message", function(e){
    var m = e.data;
    if (m.type === "pricingMode"){
      setPricingMode(m.mode);
    } else if (m.type === "playSound"){
      playSound(m.kind);
    } else if (m.type === "restoreInput"){
      /* The send never reached a user bubble (unknown skill, busy, no API key): hand the
         text back to the composer so nothing typed is lost. Existing draft text is kept
         below the restored message; a staged skill chip is restored unless one is staged. */
      if (typeof m.text === "string" && m.text) {
        inp.value = inp.value.trim() ? (m.text + "\n" + inp.value) : m.text;
        autosize();
      }
      if (m.skillName && !pendingSkill) {
        var _skHint = "";
        for (var _si = 0; _si < SKILLS.length; _si++) {
          if (SKILLS[_si].name === m.skillName) { _skHint = SKILLS[_si].hint || ""; break; }
        }
        pendingSkill = { name: m.skillName, hint: _skHint };
        renderChips();
      }
      try { inp.focus(); var _rl = inp.value.length; inp.setSelectionRange(_rl, _rl); } catch(e){}
    } else if (m.type === "settingsLoaded"){
      _stgDsKeySet = !!m.dsKeySet;
      _stgOrigBaseUrl = m.baseUrl || '';
      _stgOrigProvider = m.provider || 'deepseek';
      if (stgDsKey) { stgDsKey.value = ''; stgDsKey.placeholder = _stgDsKeySet ? (m.dsKeyHint || '(configured)') : 'sk-...'; }
      if (stgBaseUrl) stgBaseUrl.value = _stgOrigBaseUrl;
      _stgOrigWsProvider = m.webSearchProvider || 'auto';
      if (stgWsProvider) stgWsProvider.value = _stgOrigWsProvider;
      if (stgProvider) {
        stgProvider.value = _stgOrigProvider;
        // Update the key link for the current provider
        var keyLink = PROVIDER_KEY_LINKS[_stgOrigProvider];
        if (stgDsLink) {
          if (keyLink) {
            stgDsLink.style.display = '';
            stgDsLink.textContent = '\u2197 ' + keyLink.replace(/^https?:\/\//, '');
          } else {
            stgDsLink.style.display = 'none';
          }
        }
      }
    } else if (m.type === "testApiKeyResult"){
      if (m.which !== 'ds') return;
      if (stgDsTest) stgDsTest.disabled = false;
      if (m.ok){
        _stgSetResult(stgDsResult, 'ds', 'ok', '\u2713 Connected \xb7 ' + (m.latency || 0) + 'ms');
      } else {
        _stgSetResult(stgDsResult, 'ds', 'err', '\u2717 ' + (m.error || 'Failed'));
      }
    } else if (m.type === "thinking"){
      thk.style.display = m.show ? "block" : "none";
    } else if (m.type === "userEcho"){
      add("user", m.text || "", Date.now(), m.skill || null);
      if (_pendingAttachments && _pendingAttachments.length) {
        var _allU = msgs.querySelectorAll(".msgU");
        var _lastU = _allU[_allU.length - 1];
        if (_lastU) {
          var _atDiv = document.createElement("div");
          _atDiv.className = "msgU-attachments";
          _atDiv.innerHTML = _pendingAttachments.map(function(f) {
            var _n = f.path.replace(/^.*[\\/]/, '');
            var _ll = (f.startLine !== undefined && f.endLine !== undefined)
              ? ':' + f.startLine + (f.endLine !== f.startLine ? '-' + f.endLine : '') : '';
            return '<span class="chip chip-sent" title="' + escHtml(f.path) + '">' +
              (f.imageData ? '\ud83d\uddbc\ufe0f' : '\ud83d\udcc4') + ' ' + escHtml(_n) + _ll + '</span>';
          }).join('');
          var _acts = _lastU.querySelector(".msgU-acts");
          if (_acts) _lastU.insertBefore(_atDiv, _acts); else _lastU.appendChild(_atDiv);
        }
        _pendingAttachments = null;
      }
    } else if (m.type === "editFillInput"){
      // Backend truncated history; remove all DOM nodes from the edited msg onward
      var editIdx = _editPendingIdx;
      _editPendingIdx = -1;
      if (editIdx >= 0){
        var allMsgU = msgs.querySelectorAll(".msgU");
        for (var ei = 0; ei < allMsgU.length; ei++){
          if (Number(allMsgU[ei].dataset.msgIdx) >= editIdx){
            // remove this and all subsequent message nodes
            var toRemove = [];
            var nd = allMsgU[ei];
            while (nd){
              var nx = nd.nextSibling;
              if (nd !== thk && nd !== jumpBtn) toRemove.push(nd);
              nd = nx;
            }
            toRemove.forEach(function(n){ if (n.parentNode === msgs) msgs.removeChild(n); });
            _userMsgCount = editIdx;
            break;
          }
        }
      }
      inp.value = m.text || ""; autosize(); inp.focus();
      if (es && msgs.querySelectorAll(".msgU,.msgA").length === 0) es.style.display = "block";
    } else if (m.type === "replyStart"){
      /* A new reply retires the previous panel: its questions belonged to the step
         that has just been answered. */
      var oldPanels = msgs.querySelectorAll(".askPanel");
      for (var opi=0; opi<oldPanels.length; opi++) oldPanels[opi].parentNode.removeChild(oldPanels[opi]);
      curBubble = null; cur = null; curThk = null; curThkHead = null; curText = ""; toolMap = new Map();
      ensureBubble(); ascroll();
      setBusy(true); showCursor();
    } else if (m.type === "newTurn"){
      /* Same bubble for the entire user→assistant turn (GH Copilot style).
         Seal any active thinking chip first, then reset text state so the
         next replyDelta starts a fresh segment after any tool cards. */
      if (curThkHead && !curThkHead.dataset.done) {
        curThkHead.dataset.done = "1";
        /* hide the entire thinking block — disappears once turn completes */
        var slot_nt = curThkHead.parentNode;
        if (slot_nt) slot_nt.style.display = "none";
      }
      curThk = null; curThkHead = null;
      if (cur && cur.classList && cur.classList.contains("seg")) { flushRender(); cur.setAttribute("data-raw", curText || ""); }
      cur = null; curText = "";
      showCursor();
    } else if (m.type === "replyDelta"){
      ensureTextSegment();
      curText += (m.text || "");
      scheduleRender();
      var th2 = curThkHead;
      if (th2 && !th2.dataset.done) {
        th2.dataset.done = "1";
        /* hide the entire thinking block once real reply begins */
        var slot2 = th2.parentNode;
        if (slot2) slot2.style.display = "none";
      }
      showCursor();
      ascroll();
    } else if (m.type === "thinkingDelta"){
      ensureBubble();
      if (curThk === null) {
        /* After a newTurn the previous thinking was sealed; create a new
           inline chip in .flow for this iteration's reasoning. */
        makeThinkChip();
      }
      var th = curThkHead;
      if (th && th.style.display === "none") {
        th.style.display = "inline-block";
        th.dataset.start = th.dataset.start || String(Date.now());
        /* default-collapsed — user can click to expand */
      }
      if (curThk) {
        if (_fastThinking && curThk.style.display === "none") {
          /* Fast mode: keep the text out of the DOM while the section is folded.
             Appending on every delta is what makes a long think-aloud feel slow. */
          _thkBuf += (m.text || "");
        } else {
          // Flush whatever fast mode buffered, then append this delta.
          if (_thkBuf){ curThk.textContent += _thkBuf; _thkBuf = ''; }
          curThk.textContent += (m.text || "");
          /* keep view pinned to the latest reasoning text */
          curThk.scrollTop = curThk.scrollHeight;
        }
      }
      ascroll();
    } else if (m.type === "toolStart"){
      /* Issue #162 Phase 0: reuse the existing placeholder created by an
         early toolArgsDelta (when the LLM streams `content` before `path`).
         Without this, toolStart would insert a SECOND .tl-wrap and overwrite
         toolMap[id] — orphaning the first row's _streamPre (stuck "streaming…"
         forever) and producing a fileless "Edited" ghost line. */
      var _existLine = toolMap.get(m.id);
      if (_existLine && _existLine.isLine && _existLine.root) {
        _existLine.name = m.name;
        _existLine.args = m.args;
        var _args162 = parseArgs(m.args);
        var _meta162 = toolMeta(m.name);
        var _cls162 = (_existLine.root.className || "").split(/\s+/)
          .filter(function(c){ return c && !/^k-/.test(c); });
        _cls162.push("k-" + _meta162.kind);
        _existLine.root.className = _cls162.join(" ");
        var _ico162 = _existLine.root.querySelector(".ico");
        if (_ico162) _ico162.className = "ico codicon " + _meta162.icon;
        var _prose162 = _existLine.root.querySelector(".tl-prose");
        if (_prose162) _prose162.innerHTML = toolProseHtml(m.name, _args162);
      } else {
        addToolLine(m.id, m.name, m.args);
      }
    } else if (m.type === "autoApproval"){
      ensureBubble();
      var holder = curBubble.querySelector(".flow");
      var d = document.createElement("div");
      var _args2 = parseArgs(m.args);
      var meta2 = toolMeta(m.name);
      d.className = "tool k-" + meta2.kind + " " + (m.decision ? "ok" : "err");
      var tgt2 = toolTarget(m.name, _args2);
      var label = m.decision ? ("auto-allow · " + m.mode) : ("auto-deny · " + m.mode);
      d.innerHTML = "<div class=\"h\"><span class=\"chev\">▶</span><i class=\"ico codicon " + escHtml(meta2.icon) + "\"></i><span class=\"nm\">" + escHtml(meta2.verb) + "</span><span class=\"tgt\">" + escHtml(tgt2) + "</span><span class=\"st\">" + escHtml(label) + "</span></div>" +
        "<div class=\"b\"><div class=\"args\">" + escHtml(shortArgs(m.args)) + "</div></div>";
      holder.appendChild(d);
      if (cur && cur.classList && cur.classList.contains("seg")) { flushRender(); cur.setAttribute("data-raw", curText || ""); }
      cur = null; curText = "";
      d.querySelector(".h").addEventListener("click", function(){ d.classList.toggle("open"); });
    } else if (m.type === "toolArgsDelta"){
      var tcs = toolMap.get(m.id);
      if (!tcs){ addToolLine(m.id, m.name || "write_file", "{}"); tcs = toolMap.get(m.id); }
      var pre = tcs._streamPre;
      if (!pre){
        pre = document.createElement("pre");
        pre.className = "tl-stream";
        var codeEl = document.createElement("code");
        pre.appendChild(codeEl);
        /* Insert after the tool line so the live preview sits below the prose */
        var parent = tcs.root.parentNode;
        if (parent) parent.insertBefore(pre, tcs.root.nextSibling);
        tcs._streamPre = pre;
        tcs._streamCode = codeEl;
        tcs._streamBuf = "";
        tcs._streamPending = false;
      }
      tcs._streamBuf += (m.contentDelta || "");
      if (!tcs._streamPending){
        tcs._streamPending = true;
        var doStream = function(){
          tcs._streamPending = false;
          if (!tcs._streamCode) return;
          /* Limit displayed code to last 8000 chars to keep DOM cheap */
          var s = tcs._streamBuf;
          if (s.length > 8000) s = "…\n" + s.slice(-8000);
          tcs._streamCode.textContent = s;
          if (pre) pre.scrollTop = pre.scrollHeight;
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(doStream);
        else setTimeout(doStream, 16);
      }
      ascroll();
    } else if (m.type === "toolArgsFinal"){
      var tcF = toolMap.get(m.id);
      if (tcF) tcF.args = m.args || tcF.args;
    } else if (m.type === "toolStreamDelta"){
      /* Live stdout/stderr chunks from a running tool (currently run_shell).
         Append to the card body as a <pre> so the user sees a tail-like
         preview while the command runs.  Throttled via requestAnimationFrame. */
      var tcSd = toolMap.get(m.id);
      if (!tcSd || !tcSd.body) return;
      tcSd._liveBuf = (tcSd._liveBuf || "") + (m.delta || "");
      /* Ensure a <pre class="live"> exists inside the body */
      var livePre = tcSd._livePre;
      if (!livePre){
        livePre = document.createElement("pre");
        livePre.className = "live-out";
        tcSd.body.appendChild(livePre);
        tcSd._livePre = livePre;
        /* Prose lines: auto-expand detail pane at stream start */
        if (tcSd.isLine) {
          tcSd.root.classList.add("has-detail", "open");
          tcSd.body.style.display = "block";
        }
      }
      if (!tcSd._livePending){
        tcSd._livePending = true;
        var doLive = function(){
          tcSd._livePending = false;
          if (!tcSd._livePre) return;
          /* Keep DOM cheap: show only the last 6000 chars */
          var s = tcSd._liveBuf;
          if (s.length > 6000) s = "…\n" + s.slice(-6000);
          tcSd._livePre.textContent = stripAnsi(s);
          /* Auto-scroll body to bottom */
          if (tcSd.body) tcSd.body.scrollTop = tcSd.body.scrollHeight;
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(doLive);
        else setTimeout(doLive, 16);
      }
    } else if (m.type === "toolResult"){
      var tc = toolMap.get(m.id);
      if (!tc){ addToolLine(m.id, m.name || "tool", "{}"); tc = toolMap.get(m.id); }
      tc.root.classList.remove("run");
      tc.root.classList.add(m.ok ? "ok" : "err");
      if (tc._streamPre){
        tc._streamPre.classList.add("done");
        if (!m.ok) tc._streamPre.classList.add("err");
      }
      var out = String(m.output || "");
      var lines = out ? out.split(/\r?\n/).length : 0;
      var bytes = out.length;
      var resTxt;
      if (m.ok && (m.name === "write_file" || tc.name === "write_file")){
        var wargs = parseArgs(tc.args);
        var wContent = String(wargs.content || wargs.text || "");
        var wLines = wContent ? wContent.split(/\r?\n/).length : 0;
        resTxt = wLines ? "+" + wLines + " lines" : "ok";
      } else if (m.ok && (m.name === "spawn_agent" || tc.name === "spawn_agent")){
        /* Sub-agent result is Markdown — render it, show iter/tool counts from metadata header */
        var itersMatch = out.match(/\((\d+) tool calls[^)]*\)/);
        resTxt = itersMatch ? itersMatch[0] : "done";
      } else if ((m.name === "run_shell" || tc.name === "run_shell")) {
        /* Shell: build a GH-Copilot-style summary "exit N · L lines · Ts".
           shell.js may return a structured JSON object; extract displayable text
           and the numeric exitCode from it so the card shows the correct status. */
        var elapsed = tc._startedAt ? ((Date.now() - tc._startedAt) / 1000) : 0;
        var elapsedStr = elapsed >= 10 ? elapsed.toFixed(0) + "s"
                       : elapsed >=  1 ? elapsed.toFixed(1) + "s"
                       :                 Math.max(1, Math.round(elapsed * 1000)) + "ms";
        /* Resolve display text: unwrap JSON text field when present */
        var shellDisplayOut = getShellText(out);
        var shellLines = shellDisplayOut ? shellDisplayOut.split(/\r?\n/).length : 0;
        var shellBytes = shellDisplayOut.length;
        /* Prefer the exitCode field forwarded by tool-executor; fall back to text parsing */
        var shellExitCode = (m.exitCode !== undefined) ? m.exitCode : null;
        if (m.ok){
          var exitLabel = shellExitCode !== null ? "exit " + shellExitCode : "exit 0";
          resTxt = exitLabel + " · " + (shellLines > 1 ? shellLines + " lines · " : (shellBytes ? shellBytes + "B · " : "")) + elapsedStr;
        } else {
          var exitTag;
          if (shellExitCode !== null) {
            exitTag = "exit " + shellExitCode;
          } else {
            var em = out.match(/^Exit (\S+):/) || shellDisplayOut.match(/^Exit (\S+):/);
            exitTag = em ? ("exit " + em[1]) : "failed";
          }
          resTxt = exitTag + " · " + elapsedStr;
        }
      } else {
        resTxt = m.ok ? (lines>1 ? lines + " lines" : (bytes ? bytes + "B" : "ok")) : "failed";
      }
      tc.status.textContent = resTxt;
      if (tc.body && out) {
        if (tc.isLine) {
          /* Prose line: run_shell/web_search/spawn_agent now use prose rows.
             Mirror per-tool card logic, using tc.body as the expandable detail pane. */
          if (tc.name === "run_shell" || m.name === "run_shell") {
            if (tc._livePre){ tc._livePre.remove(); tc._livePre = null; }
            var runShellBody = getShellText(out);
            var outPre = document.createElement("pre");
            outPre.className = "final-out";
            outPre.textContent = stripAnsi(runShellBody);
            tc.body.appendChild(outPre);
            tc.root.classList.add("has-detail");
            if (!tc._userToggled){
              /* Always collapse on completion (success or failure). */
              tc.root.classList.remove("open"); tc.body.style.display = "none";
            }
          } else if (tc.name === "spawn_agent" || m.name === "spawn_agent") {
            var mdDiv = document.createElement("div");
            mdDiv.className = "tl-md";
            mdDiv.innerHTML = renderMd(out);
            tc.body.appendChild(mdDiv);
            tc.root.classList.add("has-detail", "open");
            tc.body.style.display = "block";
          } else if (tc.name === "read_terminal" || m.name === "read_terminal") {
            /* Terminal output may still carry control sequences from the captured stream —
               strip them for the pane. */
            var rtPre = document.createElement("pre");
            rtPre.className = "final-out";
            rtPre.textContent = stripAnsi(out);
            tc.body.appendChild(rtPre);
            tc.root.classList.add("has-detail");
            if (!tc._userToggled){
              tc.root.classList.remove("open"); tc.body.style.display = "none";
            }
          } else {
            var plainPre = document.createElement("pre");
            plainPre.className = "final-out";
            plainPre.textContent = String(out);
            tc.body.appendChild(plainPre);
            tc.root.classList.add("has-detail");
            if (!tc._userToggled){
              /* Always collapse on completion (success or failure). */
              tc.root.classList.remove("open"); tc.body.style.display = "none";
            }
          }
        } else if (tc.name === "spawn_agent" || m.name === "spawn_agent") {
          /* spawn_agent returns Markdown — render it inside the card body */
          tc.body.innerHTML = renderMd(out);
          if (!tc._userToggled) tc.root.classList.add("open");
        } else if (tc.name === "run_shell" || m.name === "run_shell") {
          /* Replace the streaming live tail with the final, complete output.
             Behaviour: always auto-collapse on completion (success or failure)
             — the header summary plus the row-level status dot is enough; users
             expand manually when they need to read full output. Respect any
             prior manual user toggle.
             When shell.js returns a structured JSON object, show the human-readable
             `text` field rather than raw JSON. */
          if (tc._livePre){ tc._livePre.remove(); tc._livePre = null; }
          var runShellBody = getShellText(out);
          var outPre = document.createElement("pre");
          outPre.className = "final-out";
          outPre.textContent = stripAnsi(runShellBody);
          tc.body.appendChild(outPre);
          if (!tc._userToggled){
            /* Always collapse on completion (success or failure). */
            tc.root.classList.remove("open");
          }
        } else if (tc.name === "read_terminal" || m.name === "read_terminal") {
          /* Terminal poll: strip ANSI/progress-bar noise; always collapse on
             completion (success or failure) — matches the unified UX with
             run_shell / web_search above. */
          tc.body.textContent = stripAnsi(out);
          if (!tc._userToggled){
            /* Always collapse on completion (success or failure). */
            tc.root.classList.remove("open");
          }
        } else if (tc.name === "web_search" || m.name === "web_search") {
          /* web_search: same rule as shell — always collapse on completion (success or failure). */
          tc.body.textContent = out;
          if (!tc._userToggled){
            /* Always collapse on completion (success or failure). */
            tc.root.classList.remove("open");
          }
        } else {
          tc.body.textContent = out;
          if (!tc._userToggled) tc.root.classList.remove("open");
        }
      }
      /* Issue #162 Phase 2: relocate the live stream preview (`.tl-stream`) into
         the detail pane on completion. Without this the preview stays inline
         under the row forever, and visually nothing distinguishes a finished
         write_file from an in-flight one. After the move the row collapses to a
         single tidy line (matching read_file UX) and the user can click to
         re-expand the patched content. */
      if (tc.isLine && tc._streamPre && tc.body && tc.root) {
        if (tc._streamPre.parentNode !== tc.body) {
          tc.body.appendChild(tc._streamPre);
        }
        tc.root.classList.add("has-detail");
        if (!tc._userToggled) {
          tc.root.classList.remove("open");
          tc.body.style.display = "none";
        }
      }
      liveGroupCompleted();
      ascroll();
    } else if (m.type === "plan"){
      renderPlan(m.steps || [], m.todos || []);
    } else if (m.type === "pendingEdits"){
      renderPendingEdits(m.items || [], m.sid || null);
    } else if (m.type === "usage"){
      bumpUsage(m.usage || {});
    } else if (m.type === "totals"){
      /* One turn spans several usage events, so only the extension knows where a
         turn ended — the turn count has to come from the stored totals. */
      sess.turns = (m.totals && m.totals.turns) || 0;
      /* The turn just ended, so the new count has to appear now rather than on
         the next usage event, which may be a whole turn away. */
      renderSessionTip();
    } else if (m.type === "ctxUsage"){
      // Issue #142 P3-3: footer ring (replaces old top bar).
      try { updateCtxRing(m.window, m.tokens, m.source, m.detail); } catch (e){}
      _updateCtxPop();
    } else if (m.type === "openCtxPop"){
      // /context asks for the popup instead of printing a multi-line report
      // into the one-line status bar.
      if (_ctxPop) _updateCtxPop(); else openCtxPop();
    } else if (m.type === "progress"){
      if (m.phase) _curPhase = m.phase;
      _curTool = m.activeTool || "";
      _renderStatus();
    } else if (m.type === "stopping"){
      _stopping = true;
      setBusy(true);
    } else if (m.type === "stopped"){
      _stopping = false;
      setBusy(false);
    } else if (m.type === "replyEnd"){
      hideCursor();
      setBusy(false);
      flushRender();
      if (curBubble) {
        /* The last segment's data-raw must exist before aggregation: written afterwards it is
           still null when the loop reads it, and the copy falls back to textContent — rendered
           text with no markdown and with code-block button labels mixed in. */
        if (cur && cur.classList && cur.classList.contains("seg")){
          cur.setAttribute("data-raw", curText || "");
        }
        /* Aggregate raw text from all flow segments for copy / regenerate. A blank line
           between segments keeps markdown blocks apart: one newline glued a heading or a list
           to the paragraph above it. */
        var segs = curBubble.querySelectorAll(".flow .msgC.seg");
        var rawParts = [];
        for (var si=0; si<segs.length; si++){
          var raw = segs[si].getAttribute("data-raw");
          rawParts.push(raw != null ? raw : (segs[si].textContent || ""));
        }
        /* Empty segments (a service fragment, a cleared bubble) must not leave runs of blank
           lines in the copied text. */
        var rawAll = rawParts.filter(function(t){ return String(t || "").trim(); }).join("\n\n");
        if (m.empty && !rawAll.trim() && !curBubble.querySelector(".tool")){
          ensureTextSegment(); cur.textContent = "(no response)";
        }
        curBubble.setAttribute("data-raw", rawAll);
        /* The finished turn gets the full bar (time, copy, regenerate). Older replies keep the
           copy-only bar add() gave them — stripping every bar in the feed would leave the whole
           history without one. */
        demoteRegen();
        var staleBar = curBubble.querySelector(".msgActs");
        if (staleBar) staleBar.parentNode.removeChild(staleBar);
        curBubble.insertAdjacentHTML("beforeend", actionBarHtml(true, Date.now()));
        /* Group all contiguous tool runs (mid-turn and trailing). */
        groupAllToolRuns();
      }
      curBubble = null; cur = null; curThk = null; curText = "";
    } else if (m.type === "askPanel"){
      renderAskPanel(m.questions);
    } else if (m.type === "approvalRequest"){
      renderApprovalCard(m);
    } else if (m.type === "approvalCancel"){
      var card = msgs.querySelector(".approval[data-id=\"" + String(m.id || "").replace(/"/g, '') + "\"]");
      if (card) {
        if (card._stopClock) card._stopClock();
        var ft = card.querySelector(".ap-ft");
        if (ft) ft.innerHTML = "<span class=\"ap-done denied\">Cancelled</span>";
        var tm = card.querySelector(".ap-tm");
        if (tm) tm.style.display = "none";
      }
    } else if (m.type === "approvalTimeout"){
      /* The extension already answered "no" on the human's behalf; retire the buttons so a late
         click cannot look like it worked. */
      var tcard = msgs.querySelector(".approval[data-id=\"" + String(m.id || "").replace(/"/g, '') + "\"]");
      if (tcard) {
        if (tcard._stopClock) tcard._stopClock();
        var secs = Math.round((Number(m.timeoutMs) || 0) / 1000) || tcard._waitSec;
        var tft = tcard.querySelector(".ap-ft");
        if (tft) tft.innerHTML = "<span class=\"ap-done denied\">Denied — no answer in " + secs + " s</span>";
        var ttm = tcard.querySelector(".ap-tm");
        if (ttm) ttm.style.display = "none";
      }
    } else if (m.type === "contextRefError"){
      var errPath = '#' + m.refType + (m.value ? ':' + m.value : '');
      var existIdx = attachedFiles.findIndex(function(f){ return f.isErr && f.path === errPath; });
      if (existIdx >= 0) {
        attachedFiles[existIdx].errText = m.text;
      } else {
        attachedFiles.push({ path: errPath, content: '', isErr: true, errText: m.text });
      }
      renderChips();
    } else if (m.type === "error"){
      addErrorCard(m);
    } else if (m.type === "serverStatus"){
      sb.style.display = m.running ? "none" : "block";
      if (!m.running) sb.textContent = "⚠ Backend server not started — will auto-start on send";
      if (dot) dot.className = "dot" + (m.running ? "" : " err");
    } else if (m.type === "providersInfo"){
      applyProvidersInfo(m.providers);
    } else if (m.type === "modelInfo"){
      if (m.provider){ switchToProvider(m.provider); }
      if (m.model){
        setModelUI(m.model);
      }
      if (m.interactionMode){
        setIModeUI(m.interactionMode);
      }
      if (m.approvalMode){ setModeUI(m.approvalMode); }
      if (typeof m.fastThinking === "boolean"){ setFastThinkingUI(m.fastThinking); }
      if (typeof m.notifyOnTurnEnd === "boolean"){ setNotifyUI(m.notifyOnTurnEnd); }
    } else if (m.type === "balanceUpdate"){
      updateBalance(m);
    } else if (m.type === "status"){
      if (m.text){ sb.textContent = m.text; sb.style.display = "block"; } else sb.style.display = "none";
    } else if (m.type === "systemNotice"){
      // Issue #82: render a persistent in-conversation card so the user knows
      // a context-altering event happened (currently: a compaction). Distinct
      // from `status` which is transient and shown only in the status bar.
      // Use textContent + appendChild (no innerHTML) to avoid any XSS risk
      // from user-provided content flowing into the DOM (CodeQL js/xss).
      var _sn = document.createElement("div");
      _sn.className = "sys-notice" + (m.kind ? " sys-notice-" + m.kind : "");
      if (m.title){
        var _snTitleEl = document.createElement("div");
        _snTitleEl.className = "sys-notice-title";
        _snTitleEl.textContent = String(m.title);
        _sn.appendChild(_snTitleEl);
      }
      if (m.body){
        var _snBodyEl = document.createElement("div");
        _snBodyEl.className = "sys-notice-body";
        _snBodyEl.textContent = String(m.body);
        _sn.appendChild(_snBodyEl);
      }
      if (thk && thk.parentNode === msgs) msgs.insertBefore(_sn, thk); else msgs.appendChild(_sn);
      ascroll();
    } else if (m.type === "sessions"){
      if (typeof m.currentWs === "string") currentWs = m.currentWs;
      if (m.full || !Array.isArray(m.changed)) {
        sessions = Array.isArray(m.items) ? m.items : [];
      } else {
        /* A delta: one entry per session that actually changed since the last post. */
        var byId = Object.create(null);
        sessions.forEach(function(s){ byId[s.id] = s; });
        (m.removed || []).forEach(function(id){ delete byId[id]; });
        (m.changed || []).forEach(function(s){ byId[s.id] = s; });
        sessions = Object.keys(byId).map(function(k){ return byId[k]; });
      }
      activeSessionId = m.activeId || null;
      updateTopTitle();
      renderSessions();
    } else if (m.type === "discussion"){
      renderDiscussion(m.state);
    } else if (m.type === "discussPick"){
      openDiscussPicker(m.items || [], m.subject || "");
    } else if (m.type === "discussStarted"){
      /* The discussion really started: only now is the composer text safe to clear — a refusal
         leaves it in place. */
      inp.value = "";
      autosize();
    } else if (m.type === "prefill"){
      if (typeof m.text === "string"){
        inp.value = m.text;
        autosize();
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    } else if (m.type === "replayStart"){
      /* Issue #143: extension is about to flood us with buffered events
         from a background session. Suppress per-event ascroll() so we
         don't queue N RAF callbacks (visible scrollbar jitter / flash). */
      _replaying = true;
    } else if (m.type === "replayEnd"){
      _replaying = false;
      /* Scroll once, after the browser has applied all the DOM updates
         from the burst. Use RAF so we run after layout. */
      if (stick) requestAnimationFrame(function(){ msgs.scrollTop = msgs.scrollHeight; });
    } else if (m.type === "sessionLoaded"){
      activeSessionId = m.id || null;
      updateTopTitle();
      /* Only restore spinner timer if the extension confirms the run is still
         in-flight (m.busy === true).  Completed runs are deleted from memory
         on the extension side, so their events are never replayed — without
         this guard a stale _sessionTimerMap entry would resurrect the spinner
         for a session whose reply is long done. */
      var _savedTs = (m.busy && activeSessionId) ? _sessionTimerMap[activeSessionId] : 0;
      if (!m.busy && activeSessionId) delete _sessionTimerMap[activeSessionId];
      resetChat();
      /* The per-session totals live in the session record, so opening a session
         (or reloading the window) restores the footer instead of starting the
         counters from zero. */
      if (m.totals) restoreTotals(m.totals);
      /* Pass preserveTimerMap=true so that if the PREVIOUS session is still
         running in the background, its _sessionTimerMap entry is kept alive
         until replyEnd/stopped fires and can clean it up with the correct id. */
      setBusy(false, true);
      sb.style.display = "none";
      var _prevReplaying = _replaying;
      _replaying = true;
      var msgsArr = m.messages || [];
      for (var k=0; k<msgsArr.length; k++){
        var mm = msgsArr[k];
        if (mm.role === "user") add("user", mm.text || "", mm.ts, mm.skill || null);
        else if (mm.role === "summary"){
          /* A compaction left behind a summary the model still carries. Shown
             collapsed, but with the fact and the body, so the panel never loses
             track of why the turns above are gone. */
          var card = document.createElement("div");
          card.className = "sys-notice";
          var n = mm.compacted | 0;
          var body = String(mm.text || "").trim();
          card.innerHTML =
            "<div class=\"sys-notice-title\">History compacted" + (n > 0 ? " — " + n + " earlier cards hidden" : "") + "</div>";
          if (body) {
            card.insertAdjacentHTML("beforeend",
              "<details><summary>Summary kept for the model</summary><div class=\"sys-notice-body\"></div></details>");
            card.querySelector(".sys-notice-body").innerHTML = renderMd(body);
          }
          if (thk && thk.parentNode === msgs) msgs.insertBefore(card, thk); else msgs.appendChild(card);
        }
        else if (mm.role === "assistant"){
          if (es) es.style.display = "none";
          var d = document.createElement("div");
          d.className = "msgA";
          var body = stripAskMarkup(mm.text || "");
          d.setAttribute("data-raw", body);
          d.innerHTML = "<div class=\"lbl\">DEEP COPILOT</div><div class=\"msgC\"></div>";
          if (thk && thk.parentNode === msgs) msgs.insertBefore(d, thk); else msgs.appendChild(d);
          d.querySelector(".msgC").innerHTML = renderMd(body);
          /* Every stored reply keeps a copy-only bar; regenerate belongs to the last one. */
          d.insertAdjacentHTML("beforeend", actionBarHtml(k === msgsArr.length - 1, mm.ts));
        }
      }
      _replaying = _prevReplaying;
      /* The prompt history is the feed itself; a freshly loaded session only resets the cursor. */
      histIdx = -1;
      histDraft = "";
      histAlt = false;
      /* Restore timer if this session was mid-run when we switched away.
         Call setBusy(true) first so it creates the spinner and starts the
         interval; then override _busyStartTs with the real start time so
         the elapsed display shows the correct accumulated duration rather
         than resetting to 0. Also sync the map entry. */
      if (_savedTs) {
        setBusy(true);
        _busyStartTs = _savedTs;
        if (activeSessionId) _sessionTimerMap[activeSessionId] = _savedTs;
      }
      renderSessions(); ascroll();
      /* The session list took the click; put the caret back into the composer so the user can
         type straight away. */
      setTimeout(function(){ try { inp.focus(); } catch (_) {} }, 0);
    } else if (m.type === "fileSearchResults"){
      // Merge file suggestions into the current @ popup
      if (popVisible && popKind === "at") {
        var q3 = (m.query || "").toLowerCase();
        var fileItems = (m.files || []).map(function(fp){
          return { name: "@" + fp, desc: "Attach file", filePath: fp };
        });
        // Keep AT_CMDS entries that match, then append file results
        var builtIn = AT_CMDS.filter(function(c){ return c.name.slice(1).startsWith(q3); });
        var merged = builtIn.concat(fileItems).slice(0, 30);
        if (merged.length) showPop(merged, "at", popTrigStart);
      } else if (popKind === "hash") {
        // Same merge logic for the # picker — keep built-in refs first.
        // Note: popKind is checked without requiring popVisible because when
        // no built-in refs match, the popup is hidden while file results arrive.
        var q3h = (m.query || "").toLowerCase();
        var fileItemsH = (m.files || []).map(function(fp){
          return { name: "#" + fp, desc: "Attach file", filePath: fp, ref: "file" };
        });
        var builtH = HASH_REFS.filter(function(c){
          var n = c.name.slice(1).replace(/:$/, "");
          return n.startsWith(q3h);
        });
        var mergedH = builtH.concat(fileItemsH).slice(0, 30);
        if (mergedH.length) showPop(mergedH, "hash", popTrigStart);
      }
    } else if (m.type === "setLiveSelection") {
      var _inc = m.payload || null;
      if (_inc && _liveDismissedKey) {
        var _incKey = _inc.path + ':' + _inc.startLine + ':' + _inc.endLine;
        if (_incKey === _liveDismissedKey) { /* same selection, user dismissed it — skip */ }
        else { _liveDismissedKey = null; liveSelection = _inc; renderChips(); }
      } else {
        _liveDismissedKey = null; liveSelection = _inc; renderChips();
      }
    } else if (m.type === "clearLiveSelection") {
      _liveDismissedKey = null; liveSelection = null;
      renderChips();
    } else if (m.type === "addAttachment") {
      // Extension posted a file/selection attachment via the editor context menu command.
      var p = m.payload;
      if (p && p.path) {
        var isDup = attachedFiles.some(function(f){
          return f.path === p.path && f.startLine === p.startLine && f.endLine === p.endLine;
        });
        if (!isDup) {
          attachedFiles.push({
            path:      p.path,
            content:   p.content || '',
            startLine: p.startLine,
            endLine:   p.endLine,
            lang:      p.lang,
            isFolder:  !!p.isFolder
          });
          renderChips();
        }
      }
    } else if (m.type === "addPendingAttachment") {
      // Extension resolved an inline `#ref:arg` during send(): we need the
      // chip to appear inside the CURRENT user bubble (not the next turn's
      // input), so we splice it into the pending-snapshot array that
      // `userEcho` flushes. doSend() has already cleared `attachedFiles`.
      var pp = m.payload;
      if (pp && pp.path) {
        if (!_pendingAttachments) _pendingAttachments = [];
        var dup = _pendingAttachments.some(function(f){
          return f.path === pp.path && f.startLine === pp.startLine && f.endLine === pp.endLine;
        });
        if (!dup) _pendingAttachments.push(pp);
      }
    } else if (m.type === "filePickerResult") {
      // Native VS Code file picker result — add as chip
      if (m.path) {
        if (!attachedFiles.some(function(f){ return f.path === m.path; })) {
          attachedFiles.push({ path: m.path, content: null });
          renderChips();
          requestFileContent(m.path);
        }
      }
      inp.focus();
    } else if (m.type === "fileContentResult"){
      // Update the chip's content or imageData
      for (var fi = 0; fi < attachedFiles.length; fi++) {
        if (attachedFiles[fi].path === m.path) {
          if (m.error) {
            attachedFiles.splice(fi, 1); // remove failed chip
          } else if (m.imageData) {
            attachedFiles[fi].content   = null;
            attachedFiles[fi].imageData = m.imageData;
          } else {
            attachedFiles[fi].content = m.content || '';
          }
          renderChips();
          break;
        }
      }
    } else if (m.type === "skillList"){
      // Skills are addressed as /skill:<name> (picked via /skills); they stay out of the static
      // slash list so "/" keeps showing only the short command list.
      SKILLS = (m.skills || []).map(function(sk){
        return { name: sk.name, desc: sk.desc || "", hint: sk.hint || "" };
      });
    }
  });

  /* ─── Sessions list rendering ──────────────────────────────────── */
  function relTime(ts){
    if (!ts) return "";
    var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var d = Date.now() - ts;
    if (d < 60000) return "Just now";
    if (d < 3600000) return Math.floor(d/60000) + " min ago";
    if (d < 86400000) return Math.floor(d/3600000) + " hr ago";
    if (d < 7*86400000) return Math.floor(d/86400000) + " days ago";
    var dt = new Date(ts);
    return MONTHS[dt.getMonth()] + ' ' + dt.getDate();
  }
  function dayBucket(ts){
    var now = new Date();
    var todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var yesterdayStart = todayStart - 86400000;
    var weekStart = todayStart - 6*86400000;
    if (ts >= todayStart) return "Today";
    if (ts >= yesterdayStart) return "Yesterday";
    if (ts >= weekStart) return "This week";
    return "Older";
  }

  function _wsName(p) {
    var s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
  }

  /* Floating discussion panel: whose hand-off we await, the brief, transfer and Stop.
     Rebuilt from state on every message, so a reload or a session switch cannot leave it stale. */
  function renderDiscussion(state){
    var panel = document.getElementById("discussion-panel");
    if (!state){
      if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
      return;
    }
    if (!panel){
      panel = document.createElement("div");
      panel.id = "discussion-panel";
      document.body.appendChild(panel);
    }
    panel.innerHTML = "";
    dpState = state;
    /* A new hand-off brings the panel back once; the user's own collapse wins after that. */
    if (state.brief && !state.brief.deliveredAt && state.brief.at !== dpSeenBrief) {
      dpCollapsed = false;
      dpSeenBrief = state.brief.at;
    }
    panel.className = dpCollapsed ? "dp-collapsed" : "";

    var head = document.createElement("div");
    head.className = "dp-head";

    var chev = document.createElement("span");
    chev.className = "dp-chev";
    chev.textContent = dpCollapsed ? "▸" : "▾";
    chev.title = dpCollapsed ? "Expand" : "Collapse";
    chev.addEventListener("click", function(){ dpCollapsed = !dpCollapsed; renderDiscussion(dpState); });
    head.appendChild(chev);

    var htxt = document.createElement("span");
    htxt.textContent = "Discussion";
    head.appendChild(htxt);
    panel.appendChild(head);

    /* The header is the drag handle: pointer capture keeps the move events on it even when the
       cursor leaves the card. Position is remembered per webview, so a rebuild keeps it. */
    head.style.cursor = "move";
    head.addEventListener("pointerdown", function(e){
      if (e.target && e.target.closest && (e.target.closest(".dp-chev") || e.target.closest(".dp-resize"))) return;
      var rect = panel.getBoundingClientRect();
      var dx = e.clientX - rect.left;
      var dy = e.clientY - rect.top;
      try { head.setPointerCapture(e.pointerId); } catch (_e) { /* older webviews */ }
      var move = function(ev){
        // Same bounds as the render clamp: a position that the drag allows must not be snapped
        // back by the next state post.
        var p = clampDp(ev.clientX - dx, ev.clientY - dy);
        panel.style.left = p.left + "px";
        panel.style.top = p.top + "px";
        panel.style.right = "auto";
        panel.style.bottom = "auto";
        dpPos = Object.assign({}, dpPos, { left: p.left, top: p.top });
      };
      var up = function(){
        head.removeEventListener("pointermove", move);
        head.removeEventListener("pointerup", up);
        head.removeEventListener("pointercancel", up);
        try { localStorage.setItem("deepcopilot.dpPos", JSON.stringify(dpPos)); } catch (_e) { /* ignore */ }
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", up);
      head.addEventListener("pointercancel", up);   // a rebuild mid-gesture ends here, not with pointerup
      e.preventDefault();
    });

    /* Double-clicking the header puts the card back where the stylesheet says it belongs. */
    head.addEventListener("dblclick", function(){
      dpPos = null;
      try { localStorage.removeItem("deepcopilot.dpPos"); } catch (_e) { /* ignore */ }
      panel.style.left = "";
      panel.style.top = "";
      panel.style.right = "";
      panel.style.bottom = "";
      panel.style.width = "";
      panel.style.height = "";
    });

    /* Bottom-right grip: the card grows with the pointer, clamped to the window and to a size
       where the header row and the buttons still fit. */
    var grip = document.createElement("div");
    grip.className = "dp-resize";
    grip.title = "Resize";
    panel.appendChild(grip);
    grip.addEventListener("pointerdown", function(e){
      e.preventDefault();
      var rect = panel.getBoundingClientRect();
      var sx = e.clientX, sy = e.clientY;
      var sw = rect.width, sh = rect.height;
      // From here on the card is anchored by its top-left corner, so resizing never walks left.
      panel.style.left = rect.left + "px";
      panel.style.top = rect.top + "px";
      panel.style.right = "auto";
      panel.style.bottom = "auto";
      try { grip.setPointerCapture(e.pointerId); } catch (_e) { /* older webviews */ }
      var move = function(ev){
        var w = Math.max(240, Math.min(window.innerWidth  - rect.left - 4, sw + (ev.clientX - sx)));
        var h = Math.max(140,  Math.min(window.innerHeight - rect.top  - 4, sh + (ev.clientY - sy)));
        panel.style.width  = w + "px";
        panel.style.height = h + "px";
        dpPos = Object.assign({}, dpPos, { left: rect.left, top: rect.top, w: w, h: h });
      };
      var up = function(){
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        try { localStorage.setItem("deepcopilot.dpPos", JSON.stringify(dpPos)); } catch (_e) { /* ignore */ }
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });

    var subj = document.createElement("div");
    subj.className = "dp-subject";
    subj.textContent = state.subject || "(no subject)";
    panel.appendChild(subj);

    var who = document.createElement("div");
    who.className = "dp-who";
    who.textContent = (state.aTitle || "A") + " ↔ " + (state.bTitle || "B");
    panel.appendChild(who);

    var peer = state.waiting === "a" ? (state.aTitle || "A") : (state.bTitle || "B");
    if (state.brief && state.brief.text){
      var pre = document.createElement("pre");
      pre.className = "dp-brief";
      pre.textContent = state.brief.text;
      panel.appendChild(pre);
    } else {
      var wait = document.createElement("div");
      wait.className = "dp-wait";
      wait.textContent = "Waiting for a hand-off from " + peer;
      panel.appendChild(wait);
    }

    var bar = document.createElement("div");
    bar.className = "dp-bar";

    /* A finished discussion carries its closing message into the composer instead: sending the
       same summary back to the peer would ask for a hand-off nobody may answer any more. */
    if (state.brief && state.brief.text && !state.ended){
      var go = document.createElement("button");
      go.className = "dp-btn";
      go.textContent = (state.brief.deliveredAt || state.ended) ? "Insert again" : "Send to " + peer;
      go.addEventListener("click", function(){
        if (!state.brief.deliveredAt) dpCollapsed = true;   // the step is done: get out of the way
        vscode.postMessage({ type: "discussionTransfer" });
      });
      bar.appendChild(go);
    }

    if (!state.ended){
      var fin = document.createElement("button");
      fin.className = "dp-btn dp-finish";
      fin.textContent = "Finish";
      fin.title = "End the discussion and put the closing message into the composer";
      fin.addEventListener("click", function(){ vscode.postMessage({ type: "discussionFinish" }); });
      bar.appendChild(fin);
    }

    var stop = document.createElement("button");
    stop.className = "dp-btn dp-stop";
    stop.textContent = state.ended ? "Close" : "Stop";
    stop.title = state.ended ? "Close the panel" : "Abort the discussion without a summary";
    stop.addEventListener("click", function(){ vscode.postMessage({ type: "discussionStop" }); });
    bar.appendChild(stop);

    panel.appendChild(bar);

    /* Position last: the clamp measures the card with its children in place, and it never writes
       the result back — `dpPos` is the user's preference, not the current display. */
    if (dpPos){
      var dpShow = clampDp(dpPos.left, dpPos.top);
      panel.style.left = dpShow.left + "px";
      panel.style.top = dpShow.top + "px";
      panel.style.right = "auto";
      panel.style.bottom = "auto";
      if (dpPos.w) panel.style.width  = Math.max(240, Math.min(dpPos.w, window.innerWidth  - dpShow.left)) + "px";
      // The stored height belongs to the expanded shape. Collapsed, the card is exactly its header
      // row and its buttons, so the height is dropped instead of re-applied.
      if (dpPos.h && !dpCollapsed) panel.style.height = Math.max(140,  Math.min(dpPos.h, window.innerHeight - dpShow.top))  + "px";
      else panel.style.height = "";
    }
  }

  /* Session picker for a bare /discuss: choose the peer and name the subject. */
  function openDiscussPicker(items, subject){
    var old = document.getElementById("discuss-picker");
    if (old){
      // Closing properly matters: the old dialog holds a capturing keydown listener.
      if (typeof old.__dpClose === "function") old.__dpClose();
      else if (old.parentNode) old.parentNode.removeChild(old);
    }

    var wrap = document.createElement("div");
    wrap.id = "discuss-picker";

    var box = document.createElement("div");
    box.className = "dsp-box";

    var title = document.createElement("div");
    title.className = "dsp-title";
    title.textContent = "Discuss with a session";
    box.appendChild(title);

    var subj = document.createElement("textarea");
    subj.className = "dsp-subj";
    subj.rows = 2;
    subj.placeholder = "subject (Enter adds a line, Esc closes)";
    subj.value = String(subject || "");
    box.appendChild(subj);

    var list = document.createElement("div");
    list.className = "dsp-list";
    items.forEach(function(it){
      var row = document.createElement("button");
      row.className = "dsp-row";
      row.textContent = it.title + (it.msgCount ? " · " + it.msgCount : "");
      row.addEventListener("click", function(){
        vscode.postMessage({ type: "discussPick", id: it.id, subject: String(subj.value || "").trim() });
        close();
      });
      list.appendChild(row);
    });
    box.appendChild(list);

    var cancel = document.createElement("button");
    cancel.className = "dsp-cancel";
    cancel.textContent = "Cancel";

    var onKey = function(e){
      if (e.key === "Escape"){
        e.preventDefault();
        e.stopPropagation();   // the composer closes a dialog and also sends Stop on Escape
        close();
      }
    };
    function close(){
      document.removeEventListener("keydown", onKey, true);
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    wrap.__dpClose = close;
    document.addEventListener("keydown", onKey, true);

    cancel.addEventListener("click", close);
    box.appendChild(cancel);

    wrap.appendChild(box);
    document.body.appendChild(wrap);
    /* Without the focus, typing lands in the composer behind the dialog. */
    setTimeout(function(){ subj.focus(); }, 0);
  }

  /* The session list may be closed, so the active session's name lives in the top bar. */
  function updateTopTitle(){
    var el = document.getElementById("sb-title");
    if (!el) return;
    var s = null;
    for (var i = 0; i < sessions.length; i++){
      if (sessions[i].id === activeSessionId){ s = sessions[i]; break; }
    }
    el.textContent = s ? (s.title || "") : "";
    el.title = el.textContent;
  }

  function renderSessions(){    var q = (dsearch && dsearch.value || "").trim().toLowerCase();
    var list = sessions.slice();
    if (scopeMode === "ws" && currentWs) list = list.filter(function(s){ return (s.ws||"") === currentWs; });
    if (q) list = list.filter(function(s){ return (s.title||"").toLowerCase().indexOf(q) >= 0 || (s.preview||"").toLowerCase().indexOf(q) >= 0; });
    if (!list.length){ dlist.innerHTML = '<div class="empty">' + (q ? "No matches" : (scopeMode==="ws" ? "No sessions in this workspace" : "No sessions")) + '</div>'; return; }
    // Pinned first, then by time
    list.sort(function(a,b){ return (b.pinned?1:0)-(a.pinned?1:0) || (b.updatedAt||0)-(a.updatedAt||0); });
    var total = list.length;
    if (!showAllSessions && total > SESSION_LIMIT) list = list.slice(0, SESSION_LIMIT);
    var html = "", lastBucket = "";
    list.forEach(function(s){
      var b = s.pinned ? "📌 Pinned" : dayBucket(s.updatedAt || s.createdAt || 0);
      if (b !== lastBucket){ html += '<div class="grp">' + b + '</div>'; lastBucket = b; }
      var act = (s.id === activeSessionId) ? " active" : "";
      var bsy = s.busy ? " busy" : "";
      var pnd = s.pinned ? " pinned" : "";
      var unr = s.unread ? " unread" : "";
      html += '<div class="si' + act + bsy + pnd + unr + '" data-id="' + s.id + '">' +
        '<div class="ti">' +
          (s.busy ? '<span class="busy-dot" title="Thinking…"></span>' : '') +
          (s.unread ? '<span class="unread-dot"></span>' : '') +
          escHtml(s.title || "Untitled") +
          (s.ws === currentWs
            ? ''
            : '<span class="ws-badge" title="' + escHtml(s.ws || 'no workspace') + '">' + (s.ws ? escHtml(_wsName(s.ws)) : '&mdash;') + '</span>') +
        '</div>' +
        '<div class="si-time">' + escHtml(relTime(s.updatedAt || s.createdAt || 0)) + '</div>' +
        '<div class="ops">' +
          '<button class="op-pin" title="' + (s.pinned ? 'Unpin' : 'Pin') + '">' + (s.pinned ? '📌' : '📍') + '</button>' +
          '<button class="op-dl" title="Delete">🗑</button>' +
        '</div>' +
      '</div>';
    });
    dlist.innerHTML = html;
    if (!showAllSessions && total > SESSION_LIMIT) {
      var more = document.createElement("div");
      more.className = "grp si-more";
      more.textContent = "Show all (" + total + ")";
      more.style.cursor = "pointer";
      more.addEventListener("click", function(){ showAllSessions = true; renderSessions(); });
      dlist.appendChild(more);
    }
  }
  if (dsearch) dsearch.addEventListener("input", renderSessions);
  // ── Inline rename ─────────────────────────────────────────────────────
  function startInlineRename(id){
    var si = dlist.querySelector('.si[data-id="'+id+'"]');
    if (!si) return;
    var tiEl = si.querySelector(".ti");
    var curTitle = "";
    tiEl.childNodes.forEach(function(n){ if (n.nodeType === 3) curTitle += n.nodeValue; });
    curTitle = curTitle.trim();
    var inp = document.createElement("input");
    inp.className = "si-rename-inp";
    inp.value = curTitle;
    tiEl.innerHTML = "";
    tiEl.appendChild(inp);
    inp.focus(); inp.select();
    var committed = false;
    function commit(){
      if (committed) return; committed = true;
      var nv = inp.value.trim();
      if (nv && nv !== curTitle) vscode.postMessage({type:"sessionRename", id:id, title:nv});
      else renderSessions();
    }
    inp.addEventListener("keydown", function(e){
      if (e.key === "Enter" && !e.isComposing){ e.preventDefault(); commit(); }
      else if (e.key === "Escape"){ e.preventDefault(); committed = true; renderSessions(); }
    });
    inp.addEventListener("blur", commit);
  }

  // ── right-click context menu ──────────────────────────────────────
  // ── Two-step delete: track pending state in JS (not DOM) since renderSessions() re-creates HTML ──
  var _pendingDeleteId = null, _pendingDeleteTimer = null;
  function deleteSession(id) {
    if (_pendingDeleteId === id) {
      clearTimeout(_pendingDeleteTimer); _pendingDeleteId = null; _pendingDeleteTimer = null;
      vscode.postMessage({type: "sessionDelete", id: id});
      return;
    }
    if (_pendingDeleteTimer) { clearTimeout(_pendingDeleteTimer); _pendingDeleteTimer = null; }
    var prevId = _pendingDeleteId;
    _pendingDeleteId = id;
    // Reset previous button if still in DOM
    if (prevId) {
      var pb = dlist.querySelector('.si[data-id="' + prevId + '"] .op-dl');
      if (pb) { pb.textContent = "🗑"; pb.title = "Remove"; pb.style.color = ""; }
    }
    // Mark the target button
    var btn = dlist.querySelector('.si[data-id="' + id + '"] .op-dl');
    if (btn) { btn.textContent = "✓?"; btn.title = "Click again to confirm remove"; btn.style.color = "var(--vscode-errorForeground, #f44)"; }
    _pendingDeleteTimer = setTimeout(function() {
      _pendingDeleteId = null; _pendingDeleteTimer = null;
      var b = dlist.querySelector('.si[data-id="' + id + '"] .op-dl');
      if (b) { b.textContent = "🗑"; b.title = "Remove"; b.style.color = ""; }
    }, 2500);
  }

  var ctxMenu = document.createElement("div");
  ctxMenu.id = "sess-ctx";
  ctxMenu.className = "sess-ctx";
  ctxMenu.style.display = "none";
  document.body.appendChild(ctxMenu);
  var _ctxId = null, _ctxPinned = false;
  function openCtx(e, id, pinned){
    _ctxId = id; _ctxPinned = pinned;
    ctxMenu.innerHTML =
      '<div class="ctx-item" data-action="pin">' + (pinned ? '📌 Unpin' : '📍 Pin') + '</div>' +
      '<div class="ctx-item" data-action="unread">🔵 Mark as unread</div>' +
      '<div class="ctx-sep"></div>' +
      '<div class="ctx-item" data-action="rename">✏️ Rename</div>' +
      '<div class="ctx-item" data-action="archive">📦 Archive</div>' +
      '<div class="ctx-sep"></div>' +
      '<div class="ctx-item danger" data-action="delete">🗑 Delete</div>';
    var x = e.clientX, y = e.clientY;
    ctxMenu.style.display = "block";
    var mw = ctxMenu.offsetWidth, mh = ctxMenu.offsetHeight;
    var vw = window.innerWidth, vh = window.innerHeight;
    if (x + mw > vw) x = vw - mw - 4;
    if (y + mh > vh) y = vh - mh - 4;
    ctxMenu.style.left = x + "px"; ctxMenu.style.top = y + "px";
  }
  function closeCtx(){ ctxMenu.style.display = "none"; _ctxId = null; }
  ctxMenu.addEventListener("click", function(e){
    var it = e.target.closest(".ctx-item"); if (!it || !_ctxId) return;
    var action = it.dataset.action, id = _ctxId;
    closeCtx();
    if (action === "pin")     vscode.postMessage({type:"sessionPin", id:id});
    else if (action === "unread")   vscode.postMessage({type:"sessionUnread", id:id});
    else if (action === "rename")   { startInlineRename(id); }
    else if (action === "archive")  vscode.postMessage({type:"sessionArchive", id:id});
    else if (action === "delete")   { deleteSession(id); }
  });
  document.addEventListener("click", closeCtx);

  /* Right-click on a selection inside the chat offers Copy and Quote: the native menu has no
     action that feeds the composer, and Copy alone is not enough to argue with the answer. */
  var _quoteMenu = null;
  function closeQuoteMenu(){ if (_quoteMenu) { _quoteMenu.parentNode.removeChild(_quoteMenu); _quoteMenu = null; } }

  function quoteIntoComposer(text){
    var quote = quoteLines(text);
    if (!quote) return;
    var draft = String(inp.value || "").replace(/\s+$/, "");
    /* The draft keeps its place above the quote; one newline after it puts the cursor on a fresh
       line to write the answer, without leaving a blank one behind. */
    inp.value = (draft ? draft + "\n\n" : "") + quote + "\n";
    inp.selectionStart = inp.selectionEnd = inp.value.length;
    try { autosize(); } catch(_) {}
    inp.focus();
  }
  function showQuoteMenu(x, y, text){
    closeQuoteMenu();
    /* Nothing selected means nothing to act on: no menu at all. Copy and Quote are the whole
       list — the native one is suppressed inside the chat, where cut and paste make no sense. */
    if (!text) return;
    var m = document.createElement("div");
    m.className = "ctx-quote";
    m.innerHTML = "<button type=\"button\" data-act=\"copy\">Copy<span class=\"ctx-hint\">Ctrl+C</span></button>" +
                  "<button type=\"button\" data-act=\"quote\">Quote</button>";
    document.body.appendChild(m);
    m.style.left = Math.max(8, Math.min(x, window.innerWidth  - m.offsetWidth  - 8)) + "px";
    m.style.top  = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8)) + "px";
    m.addEventListener("click", function(ev){
      var b = ev.target.closest && ev.target.closest("button[data-act]");
      if (!b) return;
      ev.stopPropagation();
      if (b.dataset.act === "quote") quoteIntoComposer(text);
      else if (b.dataset.act === "copy") {
        /* writeText returns a promise: its rejection (no permission, no focus) must not surface
           as an unhandled one, and try/catch only covers the synchronous call. */
        try { navigator.clipboard.writeText(text).catch(function(){}); } catch(_) {}
      }
      closeQuoteMenu();
    });
    _quoteMenu = m;
  }
  document.addEventListener("contextmenu", function(e){
    var t = e.target;
    /* Fields and links keep the native menu: paste is useful in one, and "Copy link address"
       is the only way to get the target in the other. Everywhere else in the chat the menu is
       ours — the native one offered cut and paste over a reply. */
    if (t.closest && t.closest("textarea,input")) return;
    if (t.closest && t.closest("a[href]")) return;
    if (!(t.closest && t.closest("#main"))) return;
    e.preventDefault();
    var sel = window.getSelection();
    showQuoteMenu(e.clientX, e.clientY, sel ? String(sel).trim() : "");
  });
  document.addEventListener("click", closeQuoteMenu);
  document.addEventListener("keydown", function(e){ if (e.key === "Escape") closeQuoteMenu(); });
  msgs.addEventListener("scroll", closeQuoteMenu, { passive: true });
  document.addEventListener("contextmenu", function(e){
    var item = e.target.closest && e.target.closest(".si");
    if (!item) return;
    e.preventDefault();
    var pinned = item.classList.contains("pinned");
    openCtx(e, item.dataset.id, pinned);
  });

  dlist.addEventListener("click", function(e){
    var btnPin = e.target.closest && e.target.closest("button.op-pin");
    var btnDl  = e.target.closest && e.target.closest("button.op-dl");
    var item   = e.target.closest && e.target.closest(".si");
    if (!item) return;
    var id = item.dataset.id;
    if (btnDl){ e.stopPropagation(); deleteSession(id); return; }
    if (btnPin){ e.stopPropagation(); vscode.postMessage({type:"sessionPin", id:id}); return; }
    vscode.postMessage({type:"sessionLoad", id:id});
  });

  /* ── Inline user-message edit (GH Copilot style) ──────────────── */
  function enterEditMode(msgU){
    if (!msgU || msgU.classList.contains("editing")) return;
    /* If another bubble is being edited, cancel it first */
    var open = msgs.querySelector(".msgU.editing");
    if (open && open !== msgU) exitEditMode(open, false);
    var orig = msgU.dataset.origText || "";
    msgU.classList.add("editing");
    var editor = document.createElement("div");
    editor.className = "msgU-editor";
    editor.innerHTML =
      "<textarea spellcheck=\"false\"></textarea>" +
      "<div class=\"msgU-editor-bar\">" +
        "<span class=\"hint\">Enter Enter to submit · Shift+Enter for newline · Esc to cancel</span>" +
        "<button class=\"btn-cancel\" type=\"button\">Cancel</button>" +
        "<button class=\"btn-save\" type=\"button\">Save</button>" +
      "</div>";
    msgU.appendChild(editor);
    var ta = editor.querySelector("textarea");
    ta.value = orig;
    /* Auto-grow textarea to content */
    function grow(){
      ta.style.height = "auto";
      ta.style.height = Math.min(ta.scrollHeight, 240) + "px";
    }
    ta.addEventListener("input", function(){
      /* A changed text invalidates the confirmation: warn again before the next attempt. */
      editor.dataset.confirmed = "";
      var w = editor.querySelector(".msgU-edit-warn");
      if (w) w.remove();
      var s = editor.querySelector(".btn-save");
      if (s) s.textContent = "Save";
      grow();
    });
    setTimeout(function(){ grow(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 0);
    var btnSave = editor.querySelector(".btn-save");
    var btnCancel = editor.querySelector(".btn-cancel");
    btnSave.addEventListener("click", function(){ submitEdit(msgU); });
    btnCancel.addEventListener("click", function(){ exitEditMode(msgU, false); });
    ta.addEventListener("keydown", function(e){
      if (e.key === "Escape"){ e.preventDefault(); exitEditMode(msgU, false); return; }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing){ e.preventDefault(); submitEdit(msgU); return; }
    });
  }
  function exitEditMode(msgU, keepText){
    if (!msgU || !msgU.classList.contains("editing")) return;
    msgU.classList.remove("editing");
    var editor = msgU.querySelector(".msgU-editor");
    if (editor) editor.remove();
    if (!keepText){
      /* The bubble shows the visible text: origText keeps the hidden reminders for Edit. */
      var body = msgU.querySelector(".msgU-body");
      if (body) body.textContent = userShownText(msgU.dataset.origText || "");
    }
  }
  function submitEdit(msgU){
    var editor = msgU.querySelector(".msgU-editor");
    if (!editor) return;
    var ta = editor.querySelector("textarea");
    var newText = (ta.value || "").trim();
    var skill = msgU.dataset.skill || "";
    if (!newText && !skill){ exitEditMode(msgU, false); return; }
    var idx = Number(msgU.dataset.msgIdx);
    var allMsgU = msgs.querySelectorAll(".msgU");
    /* Editing cuts the history at this question: the turns below it refer to text that no longer
     * exists, and their tool calls are paired with answers that no longer apply. Say the price
     * once, before the cut, and let the second press mean "yes, drop them". */
    var pos = -1;
    for (var p = 0; p < allMsgU.length; p++){ if (allMsgU[p] === msgU){ pos = p; break; } }
    var later = pos >= 0 ? allMsgU.length - 1 - pos : 0;
    if (later > 0 && editor.dataset.confirmed !== "1"){
      editor.dataset.confirmed = "1";
      var warn = editor.querySelector(".msgU-edit-warn");
      if (!warn){
        warn = document.createElement("div");
        warn.className = "msgU-edit-warn";
        editor.insertBefore(warn, editor.querySelector(".msgU-editor-bar"));
      }
      warn.textContent = (later === 1
        ? "Saving drops the 1 turn below this question."
        : "Saving drops the " + later + " turns below this question.") + " Press Save again to confirm.";
      var save = editor.querySelector(".btn-save");
      if (save) save.textContent = later === 1 ? "Drop 1 turn" : "Drop " + later + " turns";
      return;
    }
    /* Remove all DOM nodes from this bubble onward (provider replay will rebuild) */
    /* The extension cannot count bubbles — its history also carries checkpoints and reminders —
     * so it gets the distance from the end, where the panel and the context agree. */
    var fromEnd = later;
    for (var i = 0; i < allMsgU.length; i++){
      if (Number(allMsgU[i].dataset.msgIdx) >= idx){
        var n = allMsgU[i];
        while (n){
          var nx = n.nextSibling;
          if (n !== thk && n !== jumpBtn && n.parentNode === msgs) msgs.removeChild(n);
          n = nx;
        }
        break;
      }
    }
    _userMsgCount = idx;
    _editPendingIdx = -1;
    /* Tell extension to truncate AND resend in one step */
    vscode.postMessage({ type: "editUserSubmit", index: idx, indexFromEnd: fromEnd, text: newText, skillName: skill || null });
  }

  /* Click delegation: code-block copy/insert buttons + file path links */
  msgs.addEventListener("click", function(e){
    var t = e.target;
    /* Ignore clicks inside the active editor (textarea/buttons) */
    if (t.closest && t.closest(".msgU-editor")) return;
    if (t.classList.contains("cb-copy")){
      var pre = t.closest("pre.cb"); if (!pre) return;
      var code = decodeURIComponent(pre.getAttribute("data-code") || "");
      navigator.clipboard.writeText(code).then(function(){
        var orig = t.textContent; t.textContent = "✓ Copied"; t.classList.add("copied");
        setTimeout(function(){ t.textContent = orig; t.classList.remove("copied"); }, 1500);
      });
      return;
    }
    if (t.classList.contains("cb-insert")){
      var pre2 = t.closest("pre.cb"); if (!pre2) return;
      var code2 = decodeURIComponent(pre2.getAttribute("data-code") || "");
      vscode.postMessage({type:"insert", code: code2});
      var orig2 = t.textContent; t.textContent = "✓ Inserted";
      setTimeout(function(){ t.textContent = orig2; }, 1500);
      return;
    }
    if (t.classList.contains("cb-term")){
      t.blur();
      var preT = t.closest("pre.cb"); if (!preT) return;
      var codeT = decodeURIComponent(preT.getAttribute("data-code") || "");
      var langT = preT.getAttribute("data-lang") || "";
      vscode.postMessage({type:"insertTerminal", code: codeT, lang: langT});
      var origT = t.textContent; t.textContent = "✓ Inserted";
      setTimeout(function(){ t.textContent = origT; }, 1500);
      return;
    }
    if (t.classList.contains("cb-run")){
      t.blur();
      var preR = t.closest("pre.cb"); if (!preR) return;
      var codeR = decodeURIComponent(preR.getAttribute("data-code") || "");
      var langR = preR.getAttribute("data-lang") || "";
      vscode.postMessage({type:"runTerminal", code: codeR, lang: langR});
      var origR = t.textContent; t.textContent = "▶ Running…";
      setTimeout(function(){ t.textContent = origR; }, 1800);
      return;
    }
    if (t.classList.contains("cb-fold")){
      var preF = t.closest("pre.cb"); if (!preF) return;
      preF.classList.toggle("expanded");
      t.textContent = preF.classList.contains("expanded")
        ? "↑ Fold"
        : "… Expand all " + (preF.getAttribute("data-lines") || "?") + " lines";
      return;
    }
    if (t.classList.contains("cb-apply")){
      var preA = t.closest("pre.cb"); if (!preA) return;
      var codeA = decodeURIComponent(preA.getAttribute("data-code") || "");
      var langA = preA.getAttribute("data-lang") || "";
      vscode.postMessage({type:"codeBlockApply", code: codeA, lang: langA});
      var origA = t.textContent; t.textContent = "✓ Applying…";
      setTimeout(function(){ t.textContent = origA; }, 2000);
      return;
    }
    if (t.classList.contains("cb-newfile")){
      var preN = t.closest("pre.cb"); if (!preN) return;
      var codeN = decodeURIComponent(preN.getAttribute("data-code") || "");
      var langN = preN.getAttribute("data-lang") || "";
      vscode.postMessage({type:"codeBlockCreate", code: codeN, lang: langN});
      var origN = t.textContent; t.textContent = "✓ Created";
      setTimeout(function(){ t.textContent = origN; }, 2000);
      return;
    }
    /* ── File path link → open in main editor (left side) ── */
    var fl = t.closest && t.closest("a.flink");
    if (fl){
      e.preventDefault();
      var fp = fl.getAttribute("data-path") || "";
      var ln = parseInt(fl.getAttribute("data-line") || "0", 10) || 0;
      if (fp) vscode.postMessage({ type: "openFile", path: fp, line: ln });
      return;
    }
    /* ── #8 Phase 6: error card retry ── */
    if (t.classList.contains("errRetry")){
      if (busy) return;
      var card = t.closest(".errCard"); if (card) card.parentNode.removeChild(card);
      vscode.postMessage({type:"regenerate"});
      return;
    }
    /* ── #6 Phase 4: per-message action bar ── */
    var maBtn = t.closest && t.closest(".ma");
    if (maBtn){
      var bub = maBtn.closest(".msgA") || maBtn.closest(".msgU"); if (!bub) return;
      var raw = bub.getAttribute("data-raw") || bub.dataset.origText || "";
      if (maBtn.classList.contains("ma-copy")){
        vscode.postMessage({type:"copy", code: raw});
        maBtn.classList.add("copied");
        setTimeout(function(){ maBtn.classList.remove("copied"); }, 1500);
        return;
      }
      if (maBtn.classList.contains("ma-edit")){
        enterEditMode(bub);
        return;
      }
      if (maBtn.classList.contains("ma-regen")){
        if (busy) return;
        /* Remove this assistant bubble (and any later ones) from the DOM */
        var nx = bub.nextSibling;
        while (nx){
          var rm = nx; nx = nx.nextSibling;
          if (rm.nodeType === 1 && (rm.classList.contains("msgA") || rm.classList.contains("err"))) rm.parentNode.removeChild(rm);
        }
        /* Also remove the preceding user bubble — the provider will re-emit
           `userEcho` when re-handling the prompt, so leaving the old user
           bubble would cause it to appear twice. Decrement _userMsgCount so
           edit-message indexing stays in sync. */
        var prevU = bub.previousSibling;
        while (prevU && !(prevU.nodeType === 1 && prevU.classList && prevU.classList.contains("msgU"))) {
          prevU = prevU.previousSibling;
        }
        if (prevU) {
          prevU.parentNode.removeChild(prevU);
          if (_userMsgCount > 0) _userMsgCount--;
        }
        bub.parentNode.removeChild(bub);
        vscode.postMessage({type:"regenerate"});
        return;
      }
    }
    var a = t.closest && t.closest("a.flink");
    if (a){
      e.preventDefault();
      vscode.postMessage({type:"openFile", path: a.getAttribute("data-path"), line: parseInt(a.getAttribute("data-line") || "0", 10) || 0});
    }
  });

  /* A pricing window closes on its own schedule; this poll notices the new mode and
     redraws the ring from the bounds that come back in the answer. */
  setInterval(askPricingMode, 60000);
  document.addEventListener("visibilitychange", function(){ if (!document.hidden) askPricingMode(); });

  vscode.postMessage({type:"ready"});
})();
