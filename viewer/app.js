const el = id => document.getElementById(id);
const setText = (id, value) => { if (el(id).textContent !== value) el(id).textContent = value; };
const token = location.hash.slice(1) || sessionStorage.getItem('tab-ferre-viewer');
if (location.hash) {
  history.replaceState(null, '', location.pathname);
  sessionStorage.setItem('tab-ferre-viewer', token);
}
const modes = { agent: 'Agent 控制', human: '人工接管', closed: '已结束', opening: '正在创建' };
let selected, detail, seq, imageKey, imageUrl, request = 0, version = 0, playing, switching = null, connected = false;
const clock = time => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
async function rpc(action, session, args = {}, binary = false) {
  const res = await fetch('/rpc', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, session, args }) });
  if (!res.ok) throw new Error((await res.json()).error);
  return binary ? res.blob() : res.json();
}
function hideImage(text) {
  request++; imageKey = null;
  el('picture').hidden = true;
  el('picture').removeAttribute('src');
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = null;
  el('curtain').hidden = false; el('curtain').textContent = text;
}
function stopPlaying() {
  clearTimeout(playing); playing = null; el('play').textContent = '回放';
}
async function draw() {
  if (!detail) return;
  const { frames, mode } = detail;
  const index = seq == null ? frames.length - 1 : Math.max(0, frames.findIndex(frame => frame.seq === seq));
  const frame = frames[index];
  el('scrub').max = Math.max(0, frames.length - 1);
  el('scrub').value = Math.max(0, index);
  el('scrub').disabled = !frames.length;
  el('play').disabled = !frames.length;
  el('live').disabled = seq == null;
  const live = seq == null && mode === 'agent' && connected;
  el('mode').textContent = seq != null ? '录制回放' : live ? '实时观察' : !connected && mode !== 'closed' ? '扩展离线 · 最近状态' : modes[mode];
  el('timestamp').textContent = frame ? clock(frame.at) : '';
  if (seq == null && mode === 'human') return hideImage('接管期间不采集画面。交还 Agent 后恢复实时观察。');
  if (!frame || seq == null && mode === 'agent' && detail.observationError) return hideImage(detail.observationError ? `无法采集画面：${detail.observationError}` : '尚未录到画面');
  const key = `${selected}/${frame.seq}`;
  if (imageKey === key) return;
  imageKey = key;
  const turn = ++request;
  try {
    const blob = await rpc('frame', selected, { seq: frame.seq }, true);
    if (turn !== request) return;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = URL.createObjectURL(blob);
    el('picture').src = imageUrl; el('picture').hidden = false; el('curtain').hidden = true;
  } catch (error) { if (turn === request) hideImage(error.message); }
}
function pick(id) {
  if (id === selected) return;
  selected = id; version++; detail = null; seq = null; stopPlaying();
  hideImage('正在切换会话…'); el('detail').hidden = true; el('notice').textContent = '';
  refresh();
}
function renderTabs(items) {
  const nav = el('tabs'), nodes = new Map([...nav.children].map(node => [node.dataset.id, node]));
  for (const [index, item] of items.entries()) {
    let button = nodes.get(item.id);
    if (!button) {
      button = document.createElement('button'); button.dataset.id = item.id;
      button.append(document.createElement('b'), document.createElement('small'));
      button.onclick = () => pick(item.id);
    }
    nodes.delete(item.id);
    button.setAttribute('aria-current', String(item.id === selected));
    button.firstChild.textContent = item.name; button.lastChild.textContent = `${modes[item.mode]} · ${item.origin}`;
    if (nav.children[index] !== button) nav.insertBefore(button, nav.children[index] || null);
  }
  for (const button of nodes.values()) button.remove();
  el('count').textContent = items.length;
}
function renderDetail(item) {
  detail = item; el('welcome').hidden = true; el('detail').hidden = false;
  el('name').textContent = item.name; el('origin').textContent = item.origin;
  el('control-bar').dataset.mode = connected ? item.mode : 'offline';
  el('control-bar').setAttribute('aria-busy', String(Boolean(switching)));
  el('control-bar').dataset.action = switching || '';
  const states = {
    agent: ['Agent 正在操作', '接管后暂停 Agent，打开标签由你操作。'],
    human: ['你正在控制页面', 'Agent 与画面采集已暂停，完成后交还 Agent 继续。'],
    closed: ['这个会话已结束', '可以查看已保留的画面和操作记录。'],
    opening: ['正在创建标签', '标签准备好后，即可在这里接管。'],
    offline: ['扩展未连接', '连接恢复后，即可切换页面控制权。']
  };
  const [title, hint] = states[connected ? item.mode : 'offline'];
  setText('controller', title); setText('control-hint', hint);
  setText('control-label', switching === 'take' ? '正在接管…' : switching === 'resume' ? '正在交还…' : item.mode === 'human' ? '交还 Agent' : '人工接管');
  setText('reveal-label', switching === 'reveal' ? '正在打开…' : '查看标签');
  el('control').dataset.mode = item.mode;
  el('control').disabled = switching || !connected || !['agent','human'].includes(item.mode);
  el('reveal').hidden = item.mode !== 'human'; el('reveal').disabled = switching || !connected;
  const logs = item.logs.slice().reverse().map(log => {
    const line = document.createElement('li');
    line.textContent = `${clock(log.at)}  ${log.action}  ${log.outcome}`;
    return line;
  });
  el('logs').replaceChildren(...logs);
  el('tree').textContent = item.ax ? item.ax.nodes.map(node => `${'  '.repeat(Math.min(node.depth, 18))}${node.role} ${node.name}`).join('\n') || '快照中没有可见节点' : '尚无快照';
  draw();
}
async function refresh() {
  const turn = ++version;
  try {
    const [status, items] = await Promise.all([rpc('status'), rpc('list')]);
    if (turn !== version) return;
    connected = status.extension;
    el('connection').textContent = connected ? 'Chrome 已连接' : '扩展未连接';
    if (!items.some(item => item.id === selected)) { selected = items[0]?.id; detail = null; stopPlaying(); seq = null; hideImage('等待画面'); }
    renderTabs(items);
    if (!selected) {
      el('detail').hidden = true; el('welcome').hidden = false;
      el('guidance').textContent = connected ? '用 CLI 或 MCP 打开第一个后台标签。' : '请运行 npm start，在 Chrome 中加载或重新加载 TabFerre 扩展。';
      return;
    }
    const listed = items.find(item => item.id === selected);
    const needsAx = !detail || !listed || detail.axAt !== listed.axAt;
    const sections = needsAx ? null : ['logs', 'frames'];
    const item = await rpc('inspect', selected, sections ? { sections } : {});
    if (!needsAx) item.ax = detail.ax;
    if (turn === version) renderDetail(item);
  } catch (error) {
    if (turn !== version) return;
    connected = false; el('connection').textContent = '未连接';
    if (!detail) { el('welcome').hidden = false; el('guidance').textContent = `运行 tab-ferre viewer，打开带授权片段的本机地址。${error.message}`; }
    else {
      el('notice').textContent = error.message;
      el('control-bar').dataset.mode = 'offline';
      setText('controller', '连接已断开');
      setText('control-hint', '连接恢复后，即可切换页面控制权。');
      el('control').disabled = el('reveal').disabled = true;
      hideImage('连接中断');
    }
  }
}
async function control(action) {
  if (switching) return;
  switching = action; el('control').disabled = el('reveal').disabled = true;
  el('control-bar').setAttribute('aria-busy', 'true');
  el('control-bar').dataset.action = action;
  if (action === 'reveal') el('reveal-label').textContent = '正在打开…';
  else el('control-label').textContent = action === 'take' ? '正在接管…' : '正在交还…';
  const id = selected;
  try { await rpc(action, id); if (id === selected) el('notice').textContent = ''; }
  catch (error) { if (id === selected) el('notice').textContent = error.message; }
  finally { switching = null; el('control-bar').setAttribute('aria-busy', 'false'); refresh(); }
}
el('control').onclick = () => control(detail.mode === 'human' ? 'resume' : 'take');
el('reveal').onclick = () => control('reveal');
el('scrub').oninput = () => { stopPlaying(); seq = detail.frames[Number(el('scrub').value)]?.seq; draw(); };
el('live').onclick = () => { stopPlaying(); seq = null; draw(); };
el('play').onclick = () => {
  if (playing) return stopPlaying();
  const frames = detail.frames.slice();
  let index = frames.findIndex(frame => frame.seq === seq);
  if (index < 0 || index === frames.length - 1) index = 0;
  function tick() {
    const frame = frames[index++]; seq = frame.seq; draw();
    if (index === frames.length) return stopPlaying();
    el('play').textContent = '暂停';
    playing = setTimeout(tick, Math.min(5000, Math.max(100, frames[index].at - frame.at)));
  }
  tick();
};
async function poll() { await refresh(); setTimeout(poll, 1000); }
poll();
