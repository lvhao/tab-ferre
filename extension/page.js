(() => {
  if (globalThis.__tabFerrePage) return;
  globalThis.__tabFerrePage = true;
  const epoch = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  let sequence = 0, mode = 'locked', session, host, button, buttonLabel, buttonIcon, panel, statusTitle, statusHint, feedback, modeIcon, switching = false, pendingMode, announceTimer, announcePending = false, agentInputUntil = 0;
  let position, placedByUser = false, dragging, placementTimer, capture, captureTimer, annotation, annotationTimer, agentInputId;
  // Keep in sync with the drain animation on .copy in the dock stylesheet.
  const ANNOUNCE_MS = 6000;
  const message = (key, fallback, substitutions = []) => {
    try { return chrome.i18n?.getMessage(key, substitutions) || fallback; } catch { return fallback; }
  };
  const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
  const trim = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  function hidden(node) {
    return node.hidden || node.inert || node.getAttribute('aria-hidden') === 'true' || getComputedStyle(node).display === 'none' || getComputedStyle(node).visibility === 'hidden';
  }
  const icons = {
    agent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="7" width="16" height="13" rx="4"/><path d="M12 3v4M2 12v4m20-4v4M8 16h8"/><path d="M8 11v1m8-1v1"/></svg>',
    human: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V6a2 2 0 0 1 4 0v6-8a2 2 0 0 1 4 0v8-5a2 2 0 0 1 4 0v8a7 7 0 0 1-12.5 4.3L3 14.5a2 2 0 0 1 2.8-2.8L8 14"/><path d="M4 6h1M2 9h1"/></svg>'
  };
  const viewport = () => ({ width:document.documentElement.clientWidth || innerWidth, height:document.documentElement.clientHeight || innerHeight });
  // Native input is trusted, so the dock cancels trusted input while the agent owns the page
  // to keep a human from interfering. Commands that inject input open a short explicit window.
  const agentInput = () => Date.now() < agentInputUntil;
  function scrollableAt(x, y) {
    const nodes = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(x, y) : [];
    for (const node of nodes) {
      if (node === host || node === document.documentElement || node === document.body) continue;
      const style = getComputedStyle(node);
      const vertical = /(auto|scroll|overlay)/.test(style.overflowY || '') && node.scrollHeight > node.clientHeight + 1;
      const horizontal = /(auto|scroll|overlay)/.test(style.overflowX || '') && node.scrollWidth > node.clientWidth + 1;
      if (vertical || horizontal) return node;
    }
    return null;
  }
  // Background tabs can wait forever for a compositor frame, so scrolling happens in the page
  // instead of through wheel input. A page whose timeline lives in a scroll container never
  // moves the window; fall back to the scrollable element under the viewport center.
  function scrollPage(dx, dy) {
    const root = document.scrollingElement || document.documentElement;
    const view = viewport();
    const position = () => ({
      x: Number(window.scrollX) || root.scrollLeft || 0,
      y: Number(window.scrollY) || root.scrollTop || 0
    });
    const move = (node, left, top) => {
      if (typeof node.scrollBy === 'function') node.scrollBy({ left, top, behavior:'instant' });
      else { node.scrollLeft = (node.scrollLeft || 0) + left; node.scrollTop = (node.scrollTop || 0) + top; }
    };
    const before = position();
    move(window, dx, dy);
    const after = position();
    let x = after.x - before.x, y = after.y - before.y, target = 'window';
    if ((!x && dx) || (!y && dy)) {
      const node = scrollableAt(view.width / 2, view.height / 2);
      if (node) {
        const start = { x: node.scrollLeft || 0, y: node.scrollTop || 0 };
        move(node, dx - x, dy - y);
        x += (node.scrollLeft || 0) - start.x;
        y += (node.scrollTop || 0) - start.y;
        target = 'element';
      }
    }
    return { ok:true, dx, dy, scrolled:{ x, y }, target };
  }
  function moveDock(x, y) {
    const { width, height } = panel.getBoundingClientRect(), gap = 12;
    const view = viewport();
    position = {
      x: Math.max(gap, Math.min(x, view.width - width - gap)),
      y: Math.max(gap, Math.min(y, view.height - height - gap))
    };
    panel.style.left = `${position.x}px`; panel.style.top = `${position.y}px`;
    panel.dataset.above = String(position.y > view.height / 2);
    panel.dataset.align = position.x + Math.min(280, view.width - 24) > view.width - 12 ? 'right' : 'left';
  }
  function placeDock(force = false) {
    if (!panel || capture || dragging) return;
    if (placedByUser) { moveDock(position.x, position.y); return; }
    if (!force && panel.matches(':hover,:focus-within')) {
      const rect = panel.getBoundingClientRect();
      moveDock(rect.left, rect.top); return;
    }
    const { width, height } = panel.getBoundingClientRect();
    const view = viewport();
    const right = view.width - width - 12, bottom = view.height - height - 12;
    const candidates = [[right,bottom],[12,bottom]];
    for (let y = bottom - height - 12; y > 12; y -= height + 12) candidates.push([right,y],[12,y]);
    candidates.push([right,12],[12,12]);
    const current = !force && position ? candidates.findIndex(([x,y]) => Math.abs(x - position.x) < 1 && Math.abs(y - position.y) < 1) : -1;
    if (current > 0) candidates.unshift(...candidates.splice(current, 1));
    const obstacles = [];
    const add = (rect, weight) => {
      if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < view.height)
        obstacles.push({ rect, weight });
    };
    for (const node of [...document.querySelectorAll('a[href],button,input,textarea,select,[role=button],[contenteditable=true],iframe,video,img')].slice(0, 400)) {
      if (!hidden(node)) add(node.getBoundingClientRect(), node.matches('iframe,video,img') ? 1 : 50);
    }
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node, count = 0; count < 1200 && (node = walker.nextNode()); count++) {
      if (!trim(node.textContent) || node.parentElement?.closest('script,style,noscript')) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects?.() || []) add(rect, 2);
    }
    const score = ([x,y]) => obstacles.reduce((sum, { rect, weight }) => sum + weight *
      Math.max(0, Math.min(x + width + 6, rect.right) - Math.max(x - 6, rect.left)) *
      Math.max(0, Math.min(y + height + 6, rect.bottom) - Math.max(y - 6, rect.top)), 0);
    let best = candidates[0], bestScore = score(best);
    for (const candidate of candidates.slice(1)) {
      const value = score(candidate);
      if (value < bestScore) { best = candidate; bestScore = value; }
    }
    moveDock(...best);
  }
  function schedulePlacement() {
    clearTimeout(placementTimer);
    placementTimer = setTimeout(placeDock, 180);
  }
  function restoreControls(id) {
    if (!capture || capture !== id) return;
    clearTimeout(captureTimer); capture = null;
    host.style.removeProperty('visibility');
    schedulePlacement();
  }
  async function hideControls() {
    if (capture) throw new Error('Capture already in progress');
    const id = `${epoch}:${++sequence}`;
    capture = id;
    host.style.setProperty('visibility', 'hidden', 'important');
    // Recover if the worker disappears before sending capture-end.
    captureTimer = setTimeout(() => restoreControls(id), 10000);
    getComputedStyle(host).visibility;
    await new Promise(resolve => {
      let frame, nextFrame;
      const finish = () => {
        clearTimeout(timer);
        if (frame != null) cancelAnimationFrame(frame);
        if (nextFrame != null) cancelAnimationFrame(nextFrame);
        resolve();
      };
      // Background tabs can suspend animation frames; captureScreenshot also flushes style.
      const timer = setTimeout(finish, 80);
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(() => { nextFrame = requestAnimationFrame(finish); });
    });
    return { document: epoch, capture: id };
  }
  function hideAnnotations(id) {
    if (!annotation || (id && annotation.id !== id)) return;
    clearTimeout(annotationTimer);
    annotation.host.remove();
    annotation = null;
  }
  function showAnnotations(items) {
    hideAnnotations();
    if (!Array.isArray(items) || items.length > 100) throw new Error('Invalid annotations');
    const id = `${epoch}:${++sequence}`, host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483646!important;pointer-events:none!important';
    const shadow = host.attachShadow({ mode:'closed' });
    shadow.innerHTML = '<style>*{box-sizing:border-box}.mark{position:absolute;display:grid;place-items:center;min-width:20px;height:20px;padding:0 5px;border:2px solid #fff;border-radius:10px;background:#d94b3d;color:#fff;font:700 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 1px 5px #0008}</style>';
    for (const item of items) {
      if (!Number.isFinite(item.x) || !Number.isFinite(item.y) || !Number.isFinite(item.n)) continue;
      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = String(item.n);
      mark.style.left = `${Math.max(0, item.x)}px`;
      mark.style.top = `${Math.max(0, item.y)}px`;
      shadow.append(mark);
    }
    document.documentElement.append(host);
    annotation = { id, host };
    annotationTimer = setTimeout(() => hideAnnotations(id), 10000);
    return { document:epoch, annotation:id };
  }
  function bindMovement(handle) {
    handle.addEventListener('pointerdown', event => {
      if (!event.isTrusted || event.button !== 0) return;
      event.preventDefault();
      const rect = panel.getBoundingClientRect();
      dragging = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      panel.dataset.dragging = 'true';
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', event => {
      if (!event.isTrusted || dragging?.pointer !== event.pointerId) return;
      const dx = event.clientX - dragging.x, dy = event.clientY - dragging.y;
      if (Math.abs(dx) + Math.abs(dy) < 4 && !dragging.moved) return;
      dragging.moved = true; placedByUser = true;
      moveDock(dragging.left + dx, dragging.top + dy);
    });
    const end = event => {
      if (!event.isTrusted || dragging?.pointer !== event.pointerId) return;
      dragging = null; delete panel.dataset.dragging;
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('lostpointercapture', end);
    handle.addEventListener('keydown', event => {
      if (!event.isTrusted) return;
      if (event.key === 'Home') {
        event.preventDefault(); placedByUser = false; placeDock(true); return;
      }
      const delta = { ArrowLeft:[-24,0], ArrowRight:[24,0], ArrowUp:[0,-24], ArrowDown:[0,24] }[event.key];
      if (!delta) return;
      event.preventDefault();
      const rect = panel.getBoundingClientRect();
      placedByUser = true; moveDock(rect.left + delta[0], rect.top + delta[1]);
    });
  }
  function announceHandoff() {
    clearTimeout(announceTimer);
    delete panel.dataset.announce;
    // A background handoff should be announced when the person actually looks at the tab.
    if (document.visibilityState === 'hidden') { announcePending = true; return; }
    announcePending = false;
    void panel.offsetWidth; // Restart the one-shot attention animations.
    panel.dataset.announce = 'true';
    announceTimer = setTimeout(() => { delete panel.dataset.announce; announceTimer = null; }, ANNOUNCE_MS);
  }
  function dismissAnnouncement() {
    clearTimeout(announceTimer); announceTimer = null; announcePending = false;
    delete panel.dataset.announce;
  }
  function renderControl() {
    const human = mode === 'human';
    panel.dataset.mode = mode;
    panel.dataset.error = String(!feedback.hidden);
    panel.setAttribute('aria-busy', String(switching));
    if (panel.dataset.icon !== mode) {
      modeIcon.innerHTML = icons[mode];
      buttonIcon.innerHTML = icons[human ? 'agent' : 'human'];
      panel.dataset.icon = mode;
    }
    statusTitle.textContent = human
      ? message('dockHumanTitle', 'You are controlling the page')
      : message('dockAgentTitle', 'Agent is operating');
    statusHint.textContent = human
      ? message('dockHumanHint', 'The agent and screen capture are paused; hand back when finished.')
      : message('dockAgentHint', 'Take over to pause the agent and control this page yourself.');
    buttonLabel.textContent = switching
      ? pendingMode === 'human'
        ? message('dockTakingOver', 'Taking over…')
        : message('dockHandingBack', 'Handing back…')
      : human
        ? message('dockHandBack', 'Hand back to agent')
        : message('dockTakeOver', 'Take over');
    button.disabled = switching;
  }
  async function switchControl(event) {
    if (!event.isTrusted || switching) return;
    const expected = mode;
    switching = true;
    pendingMode = mode === 'agent' ? 'human' : 'agent';
    feedback.hidden = true;
    renderControl();
    try {
      const result = await chrome.runtime.sendMessage({ type: 'switch', session, expected });
      if (result.error) throw new Error(result.error);
      control(result.mode);
    } catch (error) {
      feedback.textContent = message(
        'dockSwitchFailed',
        `Switch failed: ${error.message}. Retry; if it keeps failing, reload the page and try again.`,
        [error.message]
      );
      feedback.hidden = false;
    } finally { switching = false; renderControl(); schedulePlacement(); }
  }
  function control(next, announce = true) {
    if (!['agent','human'].includes(next)) throw new Error('Invalid controller');
    const previous = mode;
    mode = next;
    if (mode === 'human') { agentInputUntil = 0; agentInputId = undefined; hideAnnotations(); }
    if (!host?.isConnected) {
      host = document.createElement('div');
      host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important';
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.innerHTML = `
        <style>
          :host{color-scheme:dark}
          *{box-sizing:border-box}
          .dock{--accent:#bdd0ff;--tint:#273e5c;position:absolute;right:12px;bottom:12px;width:208px;max-width:calc(100% - 24px);height:54px;pointer-events:auto;color:#f6f8fc;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;text-align:left;background:#17283d;border:1px solid #40536c;border-radius:15px;box-shadow:0 4px 16px #0c17242e,0 0 0 2px #ffffffa6;isolation:isolate;transition:border-color .35s ease,box-shadow .35s ease}
          .dock[style]{right:auto;bottom:auto}
          .dock[data-mode=agent]{--accent:#8ee7b4;width:240px;height:62px;border-color:#3f7358;box-shadow:0 4px 16px #0c17242e,0 0 0 2px #ffffffa6,0 0 0 3px #5ed99666,0 0 30px #5ed99673}
          .dock[data-mode=human]{--accent:#f4ce91;--tint:#453e36;border-color:#c9a86f;box-shadow:0 4px 16px #0c17242e,0 0 0 2px #ffffffa6,0 0 0 3px #f4ce9140,0 0 28px #f4ce9152}
          .dock[data-announce=true]{animation:dock-flash .95s ease-out}
          .dock[data-announce=true]::before{content:"";position:absolute;inset:-2px;z-index:-1;border:2px solid var(--accent);border-radius:17px;pointer-events:none;animation:halo 1.1s ease-out 2}
          .row{display:flex;align-items:center;gap:6px;padding:6px}
          .icon{display:grid;place-items:center;position:relative;flex:0 0 28px;height:34px;color:var(--accent)}
          .icon::after{content:"";position:absolute;right:0;bottom:0;width:5px;height:5px;border:2px solid #17283d;border-radius:50%;background:var(--accent);box-sizing:content-box}
          .dock[data-mode=human] .icon::after{animation:dot-breathe 2s ease-in-out infinite}
          .icon svg{width:21px;height:21px}
          .dock[data-mode=agent] .icon{flex-basis:32px;height:38px}
          .dock[data-mode=agent] .icon svg{width:24px;height:24px}
          .copy{display:none;position:absolute;left:0;bottom:calc(100% + 9px);width:280px;max-width:calc(100vw - 24px);padding:13px 15px;border:1px solid #40536c;border-radius:12px;background:#17283d;box-shadow:0 4px 16px #0c17242e;pointer-events:none;overflow:hidden}
          .dock[data-above=false] .copy{bottom:auto;top:calc(100% + 9px)}
          .dock[data-align=right] .copy{left:auto;right:0}
          .dock[data-mode=human] .copy{border-color:#7a6747}
          .dock:hover .copy,.dock:focus-within .copy,.dock[data-error=true] .copy,.dock[data-announce=true] .copy{display:block}
          .dock[data-announce=true] .copy{animation:card-in .5s cubic-bezier(.2,.8,.2,1)}
          .copy::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2px;background:linear-gradient(90deg,#f4ce91,#ffe4b5);opacity:0}
          .dock[data-announce=true] .copy::after{opacity:.8;transform-origin:left;animation:drain 6s linear forwards}
          .dock[data-dragging=true] .copy{display:none}
          .meta{display:flex;align-items:center;gap:7px;margin-bottom:2px}
          .brand{display:block;font-size:10px;line-height:14px;font-weight:500;letter-spacing:.2px;color:#a8b8cc}
          .tag{display:none;align-items:center;gap:4px;padding:1px 6px 1px 5px;border:1px solid #f4ce9147;border-radius:999px;background:#f4ce911a;color:#f4ce91;font-size:10px;line-height:13px;font-weight:600;letter-spacing:.2px}
          .dock[data-mode=human] .tag{display:inline-flex}
          .tag i{width:5px;height:5px;border-radius:50%;background:currentColor;animation:dot-breathe 2s ease-in-out infinite}
          strong{display:block;font-size:14px;line-height:22px;font-weight:600;letter-spacing:.1px}
          .hint{margin:3px 0 0;font-size:12px;line-height:18px;color:#a8b8cc}
          button{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:0;min-height:40px;padding:0 10px;border:1px solid transparent;border-radius:9px;background:var(--accent);color:#17283d;font-family:inherit;font-size:13px;line-height:1.4;font-weight:650;white-space:nowrap;cursor:pointer;transition:background .15s,transform .15s}
          .switch{flex:1}
          .dock[data-mode=agent] .switch{min-height:44px;font-size:14px}
          .dock[data-mode=human] .switch{animation:button-breathe 3.6s ease-in-out infinite}
          .switch:hover:not(:disabled){background:#d6e2ff}
          .dock[data-mode=agent] .switch:hover:not(:disabled){background:#b3f2cb}
          .dock[data-mode=human] .switch:hover:not(:disabled){background:#ffe0af}
          .switch:active:not(:disabled){transform:translateY(1px)}
          button:focus-visible{outline:2px solid #fff;outline-offset:4px}
          button:disabled{opacity:.7;cursor:wait}
          .move{flex:0 0 24px;padding:0;background:transparent;color:#a8b8cc;cursor:grab;touch-action:none}
          .move:hover{background:#304054;color:#fff}
          .move svg{width:15px;height:20px}
          .dock[data-dragging=true] .move{cursor:grabbing}
          .button-icon{display:grid;place-items:center;width:18px;height:18px}
          .button-icon svg{width:18px;height:18px}
          .dock[aria-busy=true] .button-icon svg{display:none}
          .dock[aria-busy=true] .button-icon::after{content:"";width:14px;height:14px;border:2px solid #17283d40;border-top-color:#17283d;border-radius:50%;animation:spin .8s linear infinite}
          .error{margin:8px 0 0;padding-top:8px;border-top:1px solid #855d55;color:#ffd0c5;font-size:12px;overflow-wrap:anywhere}
          .move-hint{margin:7px 0 0;font-size:11px;color:#a8b8cc}
          .viewport-edge{display:none;position:absolute;inset:0;pointer-events:none;z-index:-1}
          .dock[data-mode=human]~.viewport-edge{display:block}
          .viewport-edge::before{content:"";position:absolute;inset:0;box-shadow:inset 0 0 0 2px #f4ce91,inset 0 0 26px #f4ce914d,inset 0 0 72px #f4ce911c}
          .viewport-edge::after{content:"";position:absolute;left:0;top:0;width:32%;height:2px;background:linear-gradient(90deg,transparent,#ffe3b0,transparent);opacity:0}
          .dock[data-announce=true]~.viewport-edge::after{animation:edge-scan 1.5s cubic-bezier(.4,0,.2,1) .15s 1 both}
          [hidden]{display:none!important}
          @keyframes spin{to{transform:rotate(360deg)}}
          @keyframes dock-flash{0%{box-shadow:0 4px 16px #0c17242e,0 0 0 2px #ffffffa6,0 0 0 7px #f4ce9173,0 0 46px #f4ce918c}100%{box-shadow:0 4px 16px #0c17242e,0 0 0 2px #ffffffa6,0 0 0 3px #f4ce9140,0 0 28px #f4ce9152}}
          @keyframes halo{0%{opacity:.85;inset:-2px}100%{opacity:0;inset:-16px}}
          @keyframes button-breathe{0%,100%{box-shadow:0 0 0 0 #f4ce9100}50%{box-shadow:0 0 0 4px #f4ce9126}}
          @keyframes dot-breathe{0%,100%{box-shadow:0 0 0 0 #f4ce9100}50%{box-shadow:0 0 0 4px #f4ce9133}}
          @keyframes card-in{0%{opacity:0;transform:translateY(10px) scale(.97)}100%{opacity:1;transform:none}}
          @keyframes drain{0%{transform:scaleX(1)}100%{transform:scaleX(0)}}
          @keyframes edge-scan{0%{opacity:0;transform:translateX(-120%)}10%{opacity:1}82%{opacity:1}100%{opacity:0;transform:translateX(420%)}}
          @media(pointer:coarse){.dock{width:230px;height:58px}.dock[data-mode=agent]{width:262px;height:66px}.row{gap:8px}button{min-height:44px}.move{flex-basis:32px}}
          @media(prefers-reduced-motion:reduce){button{transition:none}.dock{transition:none}.dock[data-announce=true]{animation:none}.dock[data-announce=true]::before{display:none}.dock[data-announce=true] .copy,.dock[data-announce=true] .copy::after{animation:none}.dock[data-announce=true] .copy::after{opacity:0}.dock[data-mode=human] .switch,.dock[data-mode=human] .icon::after,.tag i,.dock[data-announce=true]~.viewport-edge::after{animation:none}.dock[aria-busy=true] .button-icon::after{animation:none}}
          @media(forced-colors:active){.dock{border:2px solid CanvasText}button{border:2px solid ButtonText}.viewport-edge{border:3px solid Highlight}.viewport-edge::before,.viewport-edge::after{display:none}}
        </style>
        <section class="dock" aria-label="${escapeHtml(message('dockAria', 'TabFerre control'))}">
          <div class="row">
            <div class="icon" aria-hidden="true"></div>
            <div class="copy"><div class="meta"><span class="brand">TabFerre</span><span class="tag" aria-hidden="true"><i></i>${escapeHtml(message('dockHumanTag', 'Human control'))}</span></div><div role="status" aria-live="polite"><strong></strong><p class="hint" id="control-hint"></p></div><p class="move-hint">${escapeHtml(message('dockMoveHint', 'Drag the handle on the right to move this panel'))}</p><p class="error" role="alert" hidden></p></div>
            <button class="switch" type="button" aria-describedby="control-hint"><span class="button-icon" aria-hidden="true"></span><span class="button-label"></span></button>
            <button class="move" type="button" aria-label="${escapeHtml(message('dockMoveAria', 'Move control panel; arrow keys adjust position; Home auto-places'))}" title="${escapeHtml(message('dockMoveTitle', 'Drag to move · arrow keys to adjust · Home to auto-place'))}"><svg viewBox="0 0 16 20" fill="currentColor" aria-hidden="true"><circle cx="5" cy="5" r="1.3"/><circle cx="11" cy="5" r="1.3"/><circle cx="5" cy="10" r="1.3"/><circle cx="11" cy="10" r="1.3"/><circle cx="5" cy="15" r="1.3"/><circle cx="11" cy="15" r="1.3"/></svg></button>
          </div>
        </section>
        <div class="viewport-edge" aria-hidden="true"></div>`;
      panel = shadow.querySelector('.dock');
      button = shadow.querySelector('button');
      buttonLabel = shadow.querySelector('.button-label');
      buttonIcon = shadow.querySelector('.button-icon');
      statusTitle = shadow.querySelector('strong');
      statusHint = shadow.querySelector('.hint');
      feedback = shadow.querySelector('.error');
      modeIcon = shadow.querySelector('.icon');
      button.addEventListener('click', switchControl);
      bindMovement(shadow.querySelector('.move'));
      panel.addEventListener('pointerleave', schedulePlacement);
      document.documentElement.append(host);
      placeDock(true);
      new MutationObserver(schedulePlacement).observe(document.body || document.documentElement, { childList:true, subtree:true, characterData:true });
    }
    // The host is a full-viewport overlay. If it accepted pointer events, Chrome would hit-test
    // the agent's own CDP clicks onto it and the page would never receive them. Only the dock
    // (pointer-events:auto) is interactive; the rest of the overlay stays transparent.
    host.style.setProperty('pointer-events', 'none', 'important');
    if (mode === 'agent' && document.activeElement?.tagName === 'IFRAME') document.activeElement.blur();
    renderControl();
    if (previous !== mode) schedulePlacement();
    if (mode === 'human' && previous !== 'human' && announce) announceHandoff();
    else if (mode === 'agent') dismissAnnouncement();
  }
  window.addEventListener('scroll', schedulePlacement, { capture:true, passive:true });
  window.addEventListener('resize', schedulePlacement);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && announcePending && mode === 'human') announceHandoff();
  });
  for (const type of ['pointerdown','pointerup','mousedown','mouseup','click','dblclick','contextmenu','keydown','keyup','beforeinput','wheel','touchstart','touchmove','dragstart','drop']) {
    window.addEventListener(type, event => {
      if (event.isTrusted && mode === 'agent' && !agentInput() && (!event.composedPath().includes(host) || ['wheel','touchmove','drop'].includes(type))) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (type === 'keydown' && event.key === 'Tab') button?.focus();
      }
    }, { capture: true, passive: false });
  }
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.type !== 'page' || sender.id !== chrome.runtime.id) return;
    try {
      if (location.origin !== msg.origin) throw new Error('Page left the approved origin');
      if (msg.action === 'control') {
        session = msg.session;
        control(msg.args.mode, msg.args.announce !== false);
        respond({ value: { document: epoch, mode } }); return;
      }
      if (session !== msg.session) throw new Error('Page not under agent control');
      if (msg.action === 'capture-end') {
        restoreControls(msg.args.capture);
        respond({ value: { document: epoch } }); return;
      }
      if (mode !== 'agent') throw new Error('Page not under agent control');
      if (msg.action === 'input-start') {
        agentInputId = msg.args?.input;
        agentInputUntil = Date.now() + Math.min(Math.max(Number(msg.args?.ms) || 60000, 1), 60000);
        respond({ value:{ document:epoch } }); return;
      }
      if (msg.action === 'input-end') {
        if (msg.args?.input === agentInputId) agentInputUntil = 0;
        respond({ value:{ document:epoch } }); return;
      }
      if (msg.action === 'capture-start') {
        hideControls().then(value => respond({ value }), error => respond({ error: error.message }));
        return true;
      }
      if (msg.action === 'annotations-start') {
        respond({ value:showAnnotations(msg.args.items) }); return;
      }
      if (msg.action === 'annotations-end') {
        hideAnnotations(msg.args.annotation);
        respond({ value:{ document:epoch } }); return;
      }
      const { action, args } = msg;
      let value = { ok: true };
      if (action === 'document') value = { document: epoch };
      else if (action === 'state') value = { document: epoch, readyState: document.readyState };
      else if (action === 'scroll') value = scrollPage(Number(args.dx) || 0, Number(args.dy) || 0);
      else throw new Error('Unknown page action');
      respond({ value });
    } catch (error) { respond({ error: error.message }); }
  });
})();
