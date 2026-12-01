import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { i18n } from './i18n-fixture.js';

const source = readFileSync(new URL('../extension/page.js', import.meta.url), 'utf8');
function page(context, sendMessage, locale = 'zh_CN') {
  const dom = new JSDOM('<main><h1>Research desk</h1><button>Read</button></main>', {
    url:'https://fixture.test', runScripts:'outside-only'
  });
  context.after(() => dom.window.close());
  const win = dom.window, clickHandlers = new WeakMap(), windowListeners = new Map();
  let receive, shadow;
  const attach = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function (options) { shadow = attach.call(this, options); return shadow; };
  const listen = win.EventTarget.prototype.addEventListener;
  win.EventTarget.prototype.addEventListener = function (type, handler, options) {
    if (type === 'click' && this.tagName === 'BUTTON') clickHandlers.set(this, handler);
    if (this === win) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(handler);
    }
    return listen.call(this, type, handler, options);
  };
  win.HTMLElement.prototype.getClientRects = () => [{}];
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  win.chrome = {
    runtime:{ id:'fixture', onMessage:{ addListener(handler) { receive = handler; } }, sendMessage },
    i18n: i18n(locale)
  };
  win.eval(source);
  function command(action, args = {}) {
    let result;
    receive({ type:'page', origin:win.location.origin, session:'session-1', action, args }, { id:'fixture' }, value => { result = value; });
    return result;
  }
  command('control', { mode:'agent' });
  return {
    win, command, shadow,
    commandAsync: (action, args = {}) => new Promise(resolve => receive({ type:'page', origin:win.location.origin, session:'session-1', action, args }, { id:'fixture' }, resolve)),
    // jsdom events are never trusted; drive the page's own capture listeners directly.
    trusted: type => {
      const event = {
        isTrusted:true, defaultPrevented:false, composedPath:() => [],
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() {}
      };
      for (const handler of windowListeners.get(type) || []) handler(event);
      return event;
    },
    button:shadow.querySelector('button'),
    dock:shadow.querySelector('.dock'),
    click:() => clickHandlers.get(shadow.querySelector('button'))({ isTrusted:true })
  };
}

test('page control dock explains both modes and only exposes control and document operations', context => {
  const ui = page(context, async () => { throw new Error('Unexpected switch'); });
  assert.equal(ui.shadow.mode, 'closed');
  assert.equal(ui.dock.dataset.mode, 'agent');
  assert.equal(ui.shadow.querySelector('strong').textContent, 'Agent 正在操作');
  assert.equal(ui.button.textContent, '人工接管');
  assert.equal(ui.button.type, 'button');
  assert.equal(ui.button.getAttribute('aria-describedby'), ui.shadow.querySelector('.hint').id);
  assert.equal(ui.shadow.querySelector('[role=status]').getAttribute('aria-live'), 'polite');
  assert.match(ui.command('snapshot').error, /Unknown page action/);
  assert.match(ui.command('click', { ref:'made-up' }).error, /Unknown page action/);
  ui.command('control', { mode:'human' });
  assert.equal(ui.shadow.querySelector('strong').textContent, '你正在控制页面');
  assert.match(ui.shadow.querySelector('.hint').textContent, /画面采集已暂停/);
  assert.equal(ui.button.textContent, '交还 Agent');
  assert.ok(ui.button.querySelector('.button-icon svg'));
  assert.equal(ui.shadow.host.style.pointerEvents, 'none');
  assert.match(ui.command('document').error, /not under agent control/);
});

test('switching shows progress, rejects duplicate and synthetic clicks, then restores the action', async context => {
  let release;
  const calls = [];
  const ui = page(context, message => {
    calls.push(message);
    return new Promise(resolve => { release = resolve; });
  });
  ui.button.click();
  assert.equal(calls.length, 0, 'site scripts cannot switch control using a synthetic click');
  const pending = ui.click();
  assert.equal(ui.button.textContent, '正在接管…');
  assert.equal(ui.button.disabled, true);
  assert.equal(ui.dock.getAttribute('aria-busy'), 'true');
  await ui.click();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { type:'switch', session:'session-1', expected:'agent' });
  // The worker broadcasts control before answering the original request.
  ui.command('control', { mode:'human' });
  assert.equal(ui.button.disabled, true);
  release({ mode:'human' });
  await pending;
  assert.equal(ui.button.textContent, '交还 Agent');
  assert.equal(ui.button.disabled, false);
  assert.equal(ui.dock.getAttribute('aria-busy'), 'false');
  assert.ok(ui.button.querySelector('.button-icon svg'), 'progress updates keep the action icon');
  const returning = ui.click();
  assert.equal(ui.button.textContent, '正在交还…');
  release({ mode:'agent' });
  await returning;
  assert.equal(ui.dock.dataset.mode, 'agent');
  assert.equal(ui.button.textContent, '人工接管');
});

test('a failed switch keeps the current controller and leaves a clear retry action', async context => {
  let failed = true;
  const ui = page(context, async () => failed ? { error:'Host is offline' } : { mode:'human' });
  await ui.click();
  const error = ui.shadow.querySelector('[role=alert]');
  assert.equal(ui.dock.dataset.mode, 'agent');
  assert.equal(ui.button.textContent, '人工接管');
  assert.equal(ui.button.disabled, false);
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /Host is offline/);
  failed = false;
  await ui.click();
  assert.equal(error.hidden, true);
  assert.equal(ui.dock.dataset.mode, 'human');
});

test('handing control to the human raises the takeover announcement until control returns', async context => {
  let next = 'human';
  const ui = page(context, async () => ({ mode: next }));
  assert.equal(ui.dock.dataset.announce, undefined);
  await ui.click();
  assert.equal(ui.dock.dataset.mode, 'human');
  assert.equal(ui.dock.dataset.announce, 'true', 'the takeover moment gets the one-shot attention treatment');
  assert.equal(ui.shadow.querySelector('.tag').textContent, '人工接管');
  next = 'agent';
  await ui.click();
  assert.equal(ui.dock.dataset.mode, 'agent');
  assert.equal(ui.dock.dataset.announce, undefined, 'returning control clears the takeover announcement');
});

test('re-installing the control dock during human control does not replay the takeover announcement', context => {
  const ui = page(context, async () => { throw new Error('Unexpected switch'); });
  ui.command('control', { mode:'human', announce:false });
  assert.equal(ui.dock.dataset.mode, 'human');
  assert.equal(ui.dock.dataset.announce, undefined, 'a page reload under existing human control stays calm');
});

test('a handoff in a background tab announces itself once the tab becomes visible', context => {
  const ui = page(context, async () => { throw new Error('Unexpected switch'); });
  let hidden = true;
  Object.defineProperty(ui.win.document, 'visibilityState', { configurable:true, get:() => hidden ? 'hidden' : 'visible' });
  ui.command('control', { mode:'human' });
  assert.equal(ui.dock.dataset.mode, 'human');
  assert.equal(ui.dock.dataset.announce, undefined, 'a hidden tab does not burn the attention burst');
  hidden = false;
  ui.win.document.dispatchEvent(new ui.win.Event('visibilitychange'));
  assert.equal(ui.dock.dataset.announce, 'true', 'the takeover is announced when the person can see it');
});

test('capture hides all page controls, preserves document identity and only its own token can restore them', async context => {
  const ui = page(context, async () => { throw new Error('Unexpected switch'); });
  const original = ui.command('document').value;
  const before = ui.dock.style.cssText;
  const pending = ui.commandAsync('capture-start');
  assert.equal(ui.shadow.host.style.visibility, 'hidden');
  assert.equal(ui.shadow.host.style.pointerEvents, 'none', 'the overlay must never intercept page pointer input');
  const { value: hidden } = await pending;
  assert.equal(hidden.document, original.document);
  assert.deepEqual(ui.command('document').value, original);
  assert.match((await ui.commandAsync('capture-start')).error, /already in progress/);
  ui.command('capture-end', { capture:'stale-token' });
  assert.equal(ui.shadow.host.style.visibility, 'hidden');
  ui.command('control', { mode:'human' });
  ui.command('capture-end', { capture:hidden.capture });
  assert.equal(ui.shadow.host.style.visibility, '');
  assert.equal(ui.shadow.host.style.pointerEvents, 'none');
  assert.equal(ui.button.textContent, '交还 Agent');
  assert.equal(ui.dock.style.cssText, before, 'restoring controls preserves their position');
});

test('automatic placement avoids page buttons and text instead of always covering one corner', async context => {
  const ui = page(context, async () => {});
  const rect = (left, top, width, height) => ({ left, top, width, height, right:left + width, bottom:top + height });
  ui.dock.getBoundingClientRect = () => rect(parseFloat(ui.dock.style.left) || 0, parseFloat(ui.dock.style.top) || 0, 208, 54);
  // A fixed action occupies the preferred bottom-right corner.
  ui.win.document.querySelector('main button').getBoundingClientRect = () => rect(780, 690, 230, 66);
  // Text occupies the other bottom corner; the middle-right edge stays clear.
  ui.win.Range.prototype.getClientRects = () => [rect(12, 690, 260, 66)];
  ui.win.dispatchEvent(new ui.win.Event('resize'));
  await new Promise(resolve => ui.win.setTimeout(resolve, 220));
  const left = parseFloat(ui.dock.style.left), top = parseFloat(ui.dock.style.top);
  assert.equal(left, ui.win.innerWidth - 208 - 12);
  assert.ok(top > 12 && top + 54 < 690, 'the compact control moves to free space along the edge');
  // A dense narrow page can have content at its corners and midpoint but a clear gap below the header.
  ui.win.Range.prototype.getClientRects = () => [rect(0,0,1024,76), rect(0,200,1024,568)];
  ui.win.document.querySelector('main button').getBoundingClientRect = () => rect(0,350,1024,70);
  ui.win.dispatchEvent(new ui.win.Event('resize'));
  await new Promise(resolve => ui.win.setTimeout(resolve, 220));
  const gap = parseFloat(ui.dock.style.top);
  assert.ok(gap >= 82 && gap + 54 <= 194, 'placement also considers blank space between the header and content');
  Object.defineProperty(ui.win.document.documentElement, 'clientWidth', { value:320 });
  ui.dock.matches = () => true; // A hover must not prevent clamping when the viewport shrinks.
  ui.win.dispatchEvent(new ui.win.Event('resize'));
  await new Promise(resolve => ui.win.setTimeout(resolve, 220));
  assert.ok(parseFloat(ui.dock.style.left) + 208 <= 308);
  assert.equal(ui.dock.dataset.align, 'right', 'the expanded explanation stays inside a narrow viewport');
});

test('annotation overlays are non-interactive, bounded and removed by their own token', context => {
  const ui = page(context, async () => {});
  const { annotation } = ui.command('annotations-start', {
    items:[{ n:1, x:10, y:20, width:100, height:30 }]
  }).value;
  const overlay = ui.win.document.documentElement.lastElementChild;
  assert.ok(annotation);
  assert.equal(overlay.style.pointerEvents,'none');
  assert.equal(overlay.style.zIndex,'2147483646');
  ui.command('annotations-end', { annotation:'stale' });
  assert.ok(overlay.isConnected);
  ui.command('annotations-end', { annotation });
  assert.equal(overlay.isConnected,false);
  assert.match(ui.command('annotations-start', { items:Array.from({ length:101 },() => ({ n:1,x:1,y:1 })) }).error,/Invalid annotations/);
});

test('scroll supports both axes while control remains agent-owned', context => {
  const ui = page(context, async () => {});
  const calls = [];
  let x = 0, y = 0;
  Object.defineProperty(ui.win, 'scrollX', { configurable:true, get:() => x });
  Object.defineProperty(ui.win, 'scrollY', { configurable:true, get:() => y });
  ui.win.scrollBy = options => { calls.push(options); x += options.left || 0; y += options.top || 0; };
  const result = ui.command('scroll', { dx:12, dy:-34 }).value;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{ left:12, top:-34, behavior:'instant' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    ok:true, dx:12, dy:-34, scrolled:{ x:12, y:-34 }, target:'window'
  });
});

test('a page that scrolls inside a container still moves under an agent scroll', context => {
  const ui = page(context, async () => {});
  ui.win.scrollBy = () => {};
  const container = ui.win.document.createElement('div');
  container.style.overflowY = 'auto';
  Object.defineProperty(container, 'scrollHeight', { value:2000 });
  Object.defineProperty(container, 'clientHeight', { value:500 });
  let top = 0;
  Object.defineProperty(container, 'scrollTop', { configurable:true, get:() => top, set:value => { top = value; } });
  container.scrollBy = options => { top += options.top || 0; };
  ui.win.document.elementsFromPoint = () => [container];
  const result = ui.command('scroll', { dy:300 }).value;
  assert.equal(result.target, 'element');
  assert.equal(result.scrolled.y, 300);
  assert.equal(top, 300);
});

test('agent input windows let native input through, then close again', async context => {
  const ui = page(context, async () => {});
  const blocked = type => ui.trusted(type).defaultPrevented;
  assert.equal(blocked('keydown'), true, 'a human cannot type while the agent owns the page');
  assert.equal(blocked('wheel'), true, 'a human cannot scroll while the agent owns the page');
  ui.command('input-start', { ms:1000 });
  assert.equal(blocked('keydown'), false, 'the agent command may type');
  assert.equal(blocked('wheel'), false, 'the agent command may scroll');
  ui.command('input-start', { ms:1000, input:'next' });
  ui.command('input-end');
  assert.equal(ui.trusted('keydown').defaultPrevented, false, 'old cleanup cannot close a newer input window');
  ui.command('input-end', { input:'next' });
  assert.equal(blocked('keydown'), true, 'the window closes when the command finishes');
  ui.command('input-start', { ms:1 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(blocked('keydown'), true, 'an abandoned window expires on its own');
  ui.command('input-start', { ms:60000 });
  ui.command('control', { mode:'human' });
  ui.command('control', { mode:'agent' });
  assert.equal(blocked('keydown'), true, 'handing control back clears the window');
});

test('page control dock follows the extension locale', context => {
  const ui = page(context, async () => {}, 'en');
  assert.equal(ui.shadow.querySelector('strong').textContent, 'Agent is operating');
  assert.equal(ui.button.textContent, 'Take over');
  assert.equal(ui.shadow.querySelector('.tag').textContent, 'Human control');
  assert.match(ui.shadow.querySelector('.hint').textContent, /Take over to pause/);
});
