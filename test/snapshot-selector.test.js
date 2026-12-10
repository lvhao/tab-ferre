import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage, scopeTree } from '../extension/native-page.js';
import { cdpFixture } from './cdp-fixture.js';

// The AX tree is spelled out instead of derived from the DOM so the golden array below is
// about the snapshot pipeline, not about jsdom's role and name computation.
const HTML = `<section aria-label="Panel"><h2>Details</h2><button id="go">Read</button>` +
  `<p>Body text</p><a id="next" href="/next">Next</a><ul><li>One</li><li>Two</li></ul>` +
  `<button id="other">Elsewhere</button></section><div><button id="out">Out</button></div>`;

function fixture(context, html = HTML) {
  const dom = new JSDOM(`<title>Fixture</title><main>${html}</main>`, {
    url:'https://fixture.test', runScripts:'outside-only'
  });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window), state = { document:'document-1' };
  const verify = async identity => {
    if (identity.document !== state.document) throw new Error('Document changed; take a fresh snapshot');
  };
  return {
    win:dom.window, cdp, state, verify,
    page:new NativePage(cdp.send, verify, dom.window.location.origin),
    identity:() => ({ document:state.document })
  };
}

const ax = (nodeId, kind, label, extra = {}) => ({
  nodeId:String(nodeId), role:{ value:kind }, name:{ value:label }, ignored:false, ...extra
});

// Chrome returns the tree in document order, so the fixture does too; `wrapper` stays ignored
// to cover an included node that only gets its depth past an excluded ancestor.
function usePanelTree(f) {
  const backend = selector => f.cdp.backend(f.win.document.querySelector(selector));
  f.cdp.tree = [
    ax('root','RootWebArea','Fixture',{ frameId:'frame-1', childIds:['main','outside'] }),
    ax('main','main','Panel',{
      backendDOMNodeId:backend('section'),
      childIds:['heading','button','para','link','list','wrapper']
    }),
    ax('heading','heading','Details',{ properties:[{ name:'level', value:{ value:2 } }] }),
    ax('button','button','Read',{ backendDOMNodeId:backend('#go') }),
    ax('para','paragraph','Body text',{ childIds:['body-text'] }),
    ax('body-text','StaticText','Body note'),
    ax('link','link','Next',{ childIds:['link-text'] }),
    ax('link-text','StaticText','More'),
    ax('list','list','Items',{ childIds:['item-one','item-two'] }),
    ax('item-one','listitem','One'),
    ax('item-two','listitem','Two',{ childIds:['item-two-text'] }),
    ax('item-two-text','StaticText','Two label'),
    ax('wrapper','generic','',{ ignored:true, childIds:['other'] }),
    ax('other','button','Elsewhere',{ backendDOMNodeId:backend('#other') }),
    ax('outside','generic','',{ childIds:['out'] }),
    ax('out','button','Out',{ backendDOMNodeId:backend('#out') })
  ];
  return f;
}

// Captured from the pre-index implementation (75d821e) with refs replaced by a placeholder,
// because a ref starts with a random per-page prefix. Every other byte is the baseline.
const GOLDEN = [
  { depth:0, role:'main', name:'Panel', disabled:false, frame:'frame-1', ref:'<ref>' },
  { depth:1, role:'heading', name:'Details', disabled:false, frame:'frame-1', level:2 },
  { depth:1, role:'button', name:'Read', disabled:false, frame:'frame-1', ref:'<ref>' },
  { depth:1, role:'paragraph', name:'Body text', disabled:false, frame:'frame-1' },
  { depth:2, role:'text', name:'Body note', disabled:false, frame:'frame-1' },
  { depth:1, role:'link', name:'Next', disabled:false, frame:'frame-1' },
  { depth:2, role:'text', name:'More', disabled:false, frame:'frame-1' },
  { depth:1, role:'list', name:'Items', disabled:false, frame:'frame-1' },
  { depth:2, role:'listitem', name:'One', disabled:false, frame:'frame-1' },
  { depth:2, role:'listitem', name:'Two', disabled:false, frame:'frame-1' },
  { depth:3, role:'text', name:'Two label', disabled:false, frame:'frame-1' },
  { depth:1, role:'button', name:'Elsewhere', disabled:false, frame:'frame-1', ref:'<ref>' }
];
const normalizeRefs = nodes => nodes.map(node =>
  Object.fromEntries(Object.entries(node).map(([key, value]) => [key, key === 'ref' ? '<ref>' : value])));

test('AC-2.1: a selector snapshot is byte-identical to the pre-index baseline', async context => {
  const f = usePanelTree(fixture(context));
  const snapshot = await f.page.snapshot(f.identity(), true, { selector:'section' });
  assert.deepEqual(normalizeRefs(snapshot.nodes), GOLDEN);
  assert.equal(snapshot.document, 'document-1');
  assert.equal(snapshot.title, 'Fixture');
  assert.equal(snapshot.url, 'https://fixture.test/');
  assert.equal(snapshot.frame, 'frame-1');
  assert.equal(snapshot.selectedFrame, 'frame-1');
  assert.equal(snapshot.truncated, false);
  // Nodes outside the selected subtree keep their refs and stay out of the answer.
  assert.ok(!snapshot.nodes.some(node => node.name === 'Out'));
  assert.ok(!snapshot.nodes.some(node => node.depth > 3));
  const refs = snapshot.nodes.flatMap(node => node.ref ?? []);
  assert.equal(new Set(refs).size, refs.length);
  assert.deepEqual(snapshot.nodes.filter(node => node.ref).map(node => node.role), ['main', 'button', 'button']);
});

test('AC-2.1: a plain snapshot still walks the whole tree without selector lookups', async context => {
  const f = usePanelTree(fixture(context));
  const snapshot = await f.page.snapshot(f.identity());
  const before = f.cdp.calls.length;
  const plain = await f.page.snapshot(f.identity());
  assert.deepEqual(plain, snapshot);
  assert.ok(plain.nodes.some(node => node.name === 'Out'));
  assert.ok(!plain.nodes.some(node => node.role === 'RootWebArea'));
  const lookups = f.cdp.calls.slice(before).map(call => call.method);
  for (const method of ['DOM.getDocument', 'DOM.querySelector', 'DOM.describeNode'])
    assert.ok(!lookups.includes(method), `${method} belongs to the selector path only`);
});

test('AC-2.2: the indexed scope equals the naive walk and is at least 5x faster on a deep chain', () => {
  const nodes = [];
  for (let index = 0; index < 20_000; index++)
    nodes.push(ax(`n${index}`, 'generic', `node ${index}`,
      index + 1 < 20_000 ? { childIds:[`n${index + 1}`] } : {}));
  const frozen = structuredClone(nodes);
  const naiveStarted = performance.now();
  const naive = naiveScope(nodes, 'n0');
  const naiveMs = performance.now() - naiveStarted;
  const indexedTimes = [];
  let indexed;
  for (let round = 0; round < 3; round++) {
    const started = performance.now();
    indexed = scopeTree(nodes, 'n0');
    indexedTimes.push(performance.now() - started);
  }
  const indexedMs = Math.min(...indexedTimes);
  assert.deepEqual(indexed, naive);
  assert.equal(indexed.length, 20_001);
  assert.deepEqual(nodes, frozen, 'scopeTree must not touch the tree it indexes');
  assert.ok(indexedMs * 5 < naiveMs, `${indexedMs}ms indexed vs ${naiveMs}ms naive`);
});

test('AC-2.3: selector misses keep their exact errors', async context => {
  const f = usePanelTree(fixture(context, `${HTML}<button id="ghost">Ghost</button>`));
  await assert.rejects(f.page.snapshot(f.identity(), true, { selector:'#absent' }),
    { name:'Error', message:'No element matches selector' });
  await assert.rejects(f.page.snapshot(f.identity(), true, { selector:'#ghost' }),
    { name:'Error', message:'Selected element is not exposed in the accessibility tree' });
  assert.equal(scopeTree(f.cdp.tree, 'not-a-node'), undefined);
});

test('scopeTree keeps tree order, follows childIds through cycles, and restates the root', () => {
  const nodes = [
    ax('root','RootWebArea','Root',{ childIds:['a','b'] }),
    ax('a','generic','A',{ childIds:['b'] }),
    ax('b','generic','B',{ childIds:['a'] }),
    ax('c','generic','C')
  ];
  const scoped = scopeTree(nodes, 'a');
  assert.deepEqual(scoped.map(node => node.nodeId), ['selector-a', 'a', 'b']);
  assert.deepEqual(scoped[0], {
    nodeId:'selector-a', role:{ value:'RootWebArea' }, name:{ value:'A' },
    frameId:undefined, childIds:['a'], ignored:false
  });
});

// The pre-index collection, kept here as the oracle: same membership, same order, same
// synthetic root, only with the per-node scan the index replaces.
function naiveScope(nodes, startId) {
  const included = new Set(), stack = [startId];
  while (stack.length) {
    const id = stack.pop();
    if (included.has(id)) continue;
    included.add(id);
    const current = nodes.find(item => item.nodeId === id);
    for (const child of current?.childIds || []) stack.push(child);
  }
  const start = nodes.find(item => item.nodeId === startId);
  const scopedRoot = {
    nodeId:`selector-${startId}`, role:{ value:'RootWebArea' }, name:start.name,
    frameId:start.frameId, childIds:[startId], ignored:false
  };
  return [scopedRoot, ...nodes.filter(item => included.has(item.nodeId))];
}
