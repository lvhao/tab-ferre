// Tab title marker for tabs a person has taken over. Independent of page.js: the marker must
// survive cross-origin navigation and permission changes where the agent dock cannot run.
(() => {
  if (globalThis.__tabFerreTitle) return;
  const MARK = '⏸ 需人工';
  const PREFIX = '⏸ 需人工 · ';
  const sanitize = (raw, max = 2000) =>
    String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, max);
  const isMarked = value => value.startsWith(MARK);
  const strip = value => {
    if (!isMarked(value)) return value;
    const rest = value.slice(MARK.length);
    return rest.startsWith(' · ') ? rest.slice(3) : rest;
  };
  const mark = original => original ? PREFIX + original : MARK;

  const guard = globalThis.__tabFerreTitle = { active: false, original: '' };
  let worker = '', seq = -1, session = null, original = '', observer = null;

  const report = title => {
    try {
      const result = chrome.runtime?.sendMessage?.({ type: 'title-changed', session, title });
      if (result?.catch) result.catch(() => {});
    } catch {}
  };
  // document.title collapses runs of whitespace on read; use the title element's raw text so
  // leading/trailing spaces in a stripped original survive a write/read round trip.
  const read = () => document.querySelector('title')?.textContent ?? document.title;
  const write = title => {
    if (read() !== title) document.title = title;
  };
  const detach = () => {
    if (observer) observer.disconnect();
    guard.active = false;
  };
  const onMutation = () => {
    if (!observer || !guard.active) return;
    const current = sanitize(read());
    if (current === mark(original)) return;
    const next = isMarked(current) ? strip(current) : current;
    if (next === original) { write(mark(original)); return; }
    original = next;
    guard.original = original;
    write(mark(original));
    report(original);
  };
  const attach = () => {
    if (!observer) observer = new MutationObserver(onMutation);
    observer.disconnect();
    const target = document.head || document.documentElement;
    if (target) observer.observe(target, { childList: true, subtree: true, characterData: true });
    guard.active = true;
  };
  const apply = incoming => {
    const current = sanitize(read());
    const next = isMarked(current) ? strip(current) : current;
    if (next !== incoming) report(next);
    original = next;
    guard.original = original;
    write(mark(original));
    attach();
  };
  const restore = () => {
    detach();
    const current = sanitize(read());
    if (!isMarked(current)) return;
    const next = sanitize(strip(current));
    write(next);
    original = next;
    guard.original = next;
  };

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (!msg || msg.type !== 'title') return;
    if (sender?.id !== chrome.runtime.id) return;
    const incoming = Number(msg.seq);
    if (msg.worker !== worker) { worker = msg.worker; seq = -1; }
    if (!Number.isFinite(incoming) || incoming < seq) { respond({ value: { stale: true } }); return; }
    seq = incoming;
    session = msg.session;
    if (msg.action === 'apply') apply(sanitize(msg.original ?? ''));
    else if (msg.action === 'restore') restore();
    respond({ value: { ok: true } });
  });
})();
