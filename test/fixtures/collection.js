const query = new URL(location.href).searchParams;
const count = Math.min(50, Math.max(1, Number(query.get('count')) || 50));
const metrics = { trustedClicks: 0, untrustedClicks: 0, requests: 0, openDetails: 0, maxOpenDetails: 0, notes: [] };
const notes = document.querySelector('#notes');
const detail = document.querySelector('#detail');
const title = document.querySelector('#title');
const paragraph = document.querySelector('#paragraph');
const comments = document.querySelector('#comments');
const report = () => { document.querySelector('#metrics').textContent = JSON.stringify(metrics); };

function request(kind, id) {
  const xhr = new XMLHttpRequest();
  const params = new URLSearchParams(query);
  params.set('id', id);
  const url = `/api/${kind}?${params}`;
  metrics.requests++;
  xhr.open('GET', url);
  xhr.responseType = 'json';
  xhr.addEventListener('load', () => {
    const value = xhr.response;
    if (xhr.status === 461) { title.textContent = '访问频繁，请稍后再试'; return; }
    if (value.challenge === 'captcha') {
      const panel = document.createElement('div');
      panel.className = 'captcha-panel';
      panel.textContent = '请完成安全验证';
      detail.replaceChildren(panel);
      return;
    }
    if (value.challenge === 'slider') {
      const panel = document.createElement('div');
      panel.className = 'slider-verify';
      panel.textContent = '请按住滑块，拖动滑块完成';
      detail.replaceChildren(panel);
      return;
    }
    if (value.challenge === 'rate') { title.textContent = '访问频繁，请稍后再试'; return; }
    if (kind === 'detail') {
      title.textContent = value.title;
      paragraph.textContent = value.paragraph;
    } else comments.replaceChildren(...value.comments.map(text => {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      return paragraph;
    }));
    report();
  });
  xhr.send();
}

for (let id = 1; id <= count; id++) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'note';
  button.textContent = `Open note ${id}`;
  button.addEventListener('click', event => {
    if (!event.isTrusted) { metrics.untrustedClicks++; report(); return; }
    metrics.trustedClicks++;
    metrics.openDetails++;
    metrics.maxOpenDetails = Math.max(metrics.maxOpenDetails, metrics.openDetails);
    metrics.notes.push({ id, isTrusted: event.isTrusted, clickedAt: performance.now() });
    history.pushState({ note: id }, '', `?${query}#note-${id}`);
    title.textContent = paragraph.textContent = '';
    comments.replaceChildren();
    detail.hidden = false;
    request('detail', id);
    request('comments', id);
    report();
  });
  notes.append(button);
}
window.addEventListener('popstate', () => {
  detail.hidden = true;
  title.textContent = paragraph.textContent = '';
  comments.replaceChildren();
  metrics.openDetails = 0;
  report();
});
report();
