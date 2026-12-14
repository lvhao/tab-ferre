import { statSync } from 'node:fs';

// A protocol fixture, not a replacement for Chrome's accessibility engine.
// Unit tests can supply AX trees directly; system tests use a small DOM fixture.
// A CDP error as Chrome's generated bindings produce it: a protocol error code plus the
// BINDINGS message, so a caller can tell "bad arguments" from "node is gone".
function protocolError(data, code = -32602) {
  const error = new Error('Invalid parameters');
  error.code = code;
  error.data = data;
  return error;
}

export function cdpFixture(win) {
  const ids = new WeakMap(), elements = new Map(), calls = [], contexts = new Map(), contextWindows = new Map();
  const trees = new Map(), owners = new Map(), frames = new Map();
  let sequence = 100, contextSequence = 7, active, objectSequence = 0;
  const objects = new Map();
  const state = {
    calls, tree: undefined, hit: undefined, contexts, contextWindows, trees, owners, frames,
    nativeInput: false, nativeKeys: false, mouseEvents: [], keyEvents: [], objectLosses: 0
  };
  state.pauseAction = action => {
    let release, announce, paused = false;
    const entered = new Promise(resolve => { announce = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    state.resumeAction = release;
    state.beforeAction = async current => {
      if (!paused && current === action) { paused = true; announce(); await held; }
    };
    return { entered, release };
  };
  const id = node => {
    if (!ids.has(node)) { ids.set(node, ++sequence); elements.set(sequence, node); }
    return ids.get(node);
  };
  const patchWindow = view => {
    const rect = { left:100, top:100, right:200, bottom:130, width:100, height:30, x:100, y:100 };
    view.HTMLElement.prototype.getClientRects = () => [rect];
    view.HTMLElement.prototype.getBoundingClientRect = () => rect;
    view.HTMLElement.prototype.scrollIntoView = () => {};
    view.document.elementFromPoint = () => {
      if (state.hit !== undefined && state.hit.ownerDocument === view.document) return state.hit;
      if (active?.ownerDocument === view.document) return active;
      return null;
    };
  };
  patchWindow(win);
  contexts.set('frame-1', 7);
  contextWindows.set(7, win);
  frames.set('frame-1', { id:'frame-1', parentId:undefined, url:win.location.href });

  function treeForDocument(document, frameId) {
    const nodes = [];
    function visit(node) {
      if (![1,3,9].includes(node.nodeType)) return;
      const backend = id(node), children = [];
      const inputType = node.nodeType === 1 && node.tagName === 'INPUT' ? String(node.type || '').toLowerCase() : '';
      const role = node.nodeType === 9 ? 'RootWebArea' : node.nodeType === 3 ? 'StaticText' :
        node.getAttribute('role') || (/^H[1-6]$/.test(node.tagName) ? 'heading' :
          ({
            MAIN:'main', BUTTON:'button', TEXTAREA:'textbox', SELECT:'combobox', OPTION:'option',
            A:'link', P:'paragraph', IFRAME:'Iframe', IMG:'image'
          })[node.tagName] ||
          (node.tagName === 'INPUT' ? ({
            checkbox:'checkbox', radio:'radio', search:'searchbox', range:'slider', number:'spinbutton'
          })[inputType] || 'textbox' : 'generic'));
      const labelled = node.nodeType === 1 && node.getAttribute('aria-labelledby')?.split(/\s+/)
        .map(key => document.getElementById(key)?.textContent).filter(Boolean).join(' ');
      const name = node.nodeType === 9 ? document.title : node.nodeType === 3 ? node.textContent :
        labelled || node.getAttribute('aria-label') || Array.from(node.labels || [], label => label.textContent).join(' ') ||
        node.getAttribute('placeholder') || node.getAttribute('alt') || node.getAttribute('title') ||
        (['heading','button','link','option'].includes(role) ? node.textContent : '');
      const ignored = node.nodeType === 1 &&
        (node.hidden || viewComputed(node).visibility === 'hidden' || viewComputed(node).display === 'none' ||
          node.getAttribute('aria-hidden') === 'true');
      const props = [];
      if (node.nodeType === 1 && node.matches(':disabled,[aria-disabled=true]'))
        props.push({ name:'disabled', value:{ value:true } });
      if (node.nodeType === 1 && typeof node.checked === 'boolean')
        props.push({ name:'checked', value:{ value:node.checked } });
      const entry = {
        nodeId:String(backend), backendDOMNodeId:backend, ignored, role:{ value:role }, name:{ value:name },
        childIds:children, properties:props, frameId
      };
      nodes.push(entry);
      if (!ignored) for (const child of node.childNodes) {
        if ([1,3].includes(child.nodeType)) {
          children.push(String(id(child)));
          visit(child);
        }
      }
    }
    visit(document);
    return nodes;
  }
  function viewComputed(node) {
    return node.ownerDocument.defaultView.getComputedStyle(node);
  }
  function frameTreeFor(id) {
    const frame = frames.get(id);
    if (!frame) return undefined;
    let securityOrigin;
    try { securityOrigin = new URL(frame.url).origin; } catch {}
    return {
      frame: { id:frame.id, url:frame.url, ...(securityOrigin && securityOrigin !== 'null' && { securityOrigin }) },
      childFrames: [...frames.values()].filter(child => child.parentId === id).map(child => frameTreeFor(child.id))
    };
  }
  function allTrees() {
    if (state.tree) return [state.tree, ...trees.values()];
    return [treeForDocument(win.document, 'frame-1'), ...trees.values()];
  }

  state.backend = id;
  state.addFrame = ({ id: frameId, parentId = 'frame-1', url, document, owner, tree }) => {
    const contextId = ++contextSequence;
    contexts.set(frameId, contextId);
    if (document?.defaultView) {
      patchWindow(document.defaultView);
      contextWindows.set(contextId, document.defaultView);
      trees.set(frameId, tree || treeForDocument(document, frameId));
    } else if (tree) trees.set(frameId, tree);
    if (owner) owners.set(frameId, id(owner));
    frames.set(frameId, { id:frameId, parentId, url:url || document?.URL || 'about:blank' });
    return contextId;
  };
  state.send = async (method, args = {}) => {
    calls.push({ method, args });
    if (method === 'Page.getFrameTree') return { frameTree:state.frameTree || frameTreeFor('frame-1') };
    if (method === 'Page.createIsolatedWorld') {
      if (!frames.has(args.frameId)) throw new Error(`No frame for given id: ${args.frameId}`);
      const contextId = contexts.get(args.frameId) || ++contextSequence;
      contexts.set(args.frameId, contextId);
      return { executionContextId:contextId };
    }
    if (method === 'Accessibility.enable') return {};
    if (method === 'Runtime.releaseObject') { objects.delete(args.objectId); return {}; }
    if (method === 'Runtime.releaseObjectGroup') {
      for (const [objectId, record] of objects)
        if (record.group === args.objectGroup) objects.delete(objectId);
      return {};
    }
    if (method === 'Accessibility.getFullAXTree') {
      if (state.tree && args.frameId === 'frame-1') return { nodes:state.tree };
      if (trees.has(args.frameId)) return { nodes:trees.get(args.frameId) };
      if (args.frameId === 'frame-1') return { nodes:treeForDocument(win.document, 'frame-1') };
      return { nodes:[] };
    }
    if (method === 'Accessibility.getPartialAXTree') {
      return { nodes:allTrees().flat().filter(node => node.backendDOMNodeId === args.backendNodeId) };
    }
    if (method === 'DOM.getDocument') return { root:{ nodeId:'document-1', backendNodeId:id(win.document) } };
    if (method === 'DOM.querySelector') {
      const node = win.document.querySelector(args.selector);
      return { nodeId:node ? `node-${id(node)}` : 0 };
    }
    if (method === 'DOM.describeNode') {
      // The protocol accepts nodeId, backendNodeId or objectId, and all three are optional
      // individually; exactly one identifies the node. Attributes come back on `node` as the
      // flat [name, value, ...] list, and `depth` bounds the children.
      let backendNodeId;
      if (args.backendNodeId !== undefined) backendNodeId = args.backendNodeId;
      else if (args.nodeId !== undefined) backendNodeId = Number(String(args.nodeId).replace(/^node-/, ''));
      else throw protocolError('Failed to deserialize params.backendNodeId - BINDINGS: mandatory field missing');
      const element = elements.get(backendNodeId);
      if (!element) throw new Error('Could not find node');
      const attributes = [];
      for (const item of element.attributes || []) attributes.push(item.name, item.value);
      return { node:{ backendNodeId, nodeId:`node-${backendNodeId}`, nodeType:1,
        nodeName:String(element.tagName || element.nodeName || '').toUpperCase(), attributes } };
    }
    if (method === 'DOM.getFrameOwner') {
      if (!owners.has(args.frameId)) throw new Error('Frame owner unavailable');
      return { backendNodeId:owners.get(args.frameId) };
    }
    if (method === 'DOM.resolveNode') {
      if (!elements.has(args.backendNodeId)) throw new Error('Could not find node');
      // Chrome hands out a fresh objectId per resolve, even for the same node; a released
      // objectId (individual or by group) is dead and fails later calls.
      const objectId = `element-${args.backendNodeId}-${++objectSequence}`;
      objects.set(objectId, { element: elements.get(args.backendNodeId), group: args.objectGroup });
      return { object:{ objectId } };
    }
    if (method === 'DOM.getAttributes') {
      // Protocol shape: getAttributes takes a mandatory frontend `nodeId` and no
      // backendNodeId. A caller that passes only the backend id is rejected the way Chrome's
      // generated dispatcher rejects it, so an implementation that guesses wrong fails here
      // instead of quietly returning nothing.
      if (!('nodeId' in args) || args.nodeId === undefined)
        throw protocolError('Failed to deserialize params.nodeId - BINDINGS: mandatory field missing');
      const element = elements.get(Number(String(args.nodeId).replace(/^node-/, '')));
      if (!element) throw new Error('Could not find node');
      const attributes = [];
      for (const item of element.attributes || []) attributes.push(item.name, item.value);
      return { attributes };
    }
    if (method === 'DOM.setFileInputFiles') {
      // Chrome populates the input and fires input/change; the fixture does the same so a test
      // can assert what the page actually received, not just which CDP command was sent.
      const backendNodeId = args.backendNodeId ??
        Number(String(args.nodeId ?? '').replace(/^node-/, ''));
      const element = elements.get(backendNodeId);
      if (!element) throw new Error('Could not find node');
      const view = element.ownerDocument?.defaultView;
      const files = (args.files || []).map(path => {
        let size = 0;
        try { size = statSync(path).size; } catch {}
        const name = String(path).split(/[\\/]/).pop();
        const file = new view.File([new Uint8Array(0)], name);
        Object.defineProperty(file, 'size', { value:size, configurable:true });
        return file;
      });
      Object.defineProperty(element, 'files', { value:files, configurable:true, writable:true });
      element.dispatchEvent(new view.Event('input', { bubbles:true }));
      element.dispatchEvent(new view.Event('change', { bubbles:true }));
      state.filesSet = { backendNodeId, files:[...(args.files || [])] };
      return {};
    }
    if (method === 'Runtime.evaluate') {
      if (args.expression !== 'globalThis') throw new Error(`Unexpected fixed expression: ${args.expression}`);
      const contextId = args.contextId ?? 7;
      if (!contextWindows.has(contextId)) throw new Error('Unknown execution context');
      return { result:{ objectId:`global-${contextId}` } };
    }
    if (method === 'Runtime.callFunctionOn') {
      // Chrome discards a remote object when its node is re-rendered or its context dies;
      // the objectId then fails this way. Tests use the counter to replay that loss.
      if (state.objectLosses > 0) {
        state.objectLosses--;
        throw new Error('Could not find object with given id');
      }
      await state.beforeAction?.(args.arguments[0]?.value);
      let view;
      if (args.objectId.startsWith('global-')) {
        const contextId = Number(args.objectId.slice('global-'.length));
        view = contextWindows.get(contextId);
        active = view;
      } else {
        const record = objects.get(args.objectId);
        if (!record) throw new Error('Could not find object with given id');
        active = record.element;
        view = active?.ownerDocument?.defaultView;
      }
      if (!view) return { exceptionDetails:{ exception:{ description:'Error: Missing execution context' } } };
      const values = args.arguments.map(item => item.objectId ? objects.get(item.objectId)?.element : item.value);
      try {
        const value = await view.eval(`(${args.functionDeclaration})`).apply(active, values);
        return { result:{ value } };
      } catch (error) {
        return { exceptionDetails:{ exception:{ description:`Error: ${error.message}` } } };
      }
    }
    if (method === 'Input.dispatchMouseEvent') {
      if (!state.nativeInput) throw new Error('Unexpected CDP command: Input.dispatchMouseEvent');
      state.mouseEvents.push(args);
      return {};
    }
    if (method === 'Input.dispatchKeyEvent') {
      if (!state.nativeKeys) throw new Error('Unexpected CDP command: Input.dispatchKeyEvent');
      state.keyEvents.push(args);
      return {};
    }
    if (method === 'Input.insertText') {
      if (!state.nativeKeys) throw new Error('Unexpected CDP command: Input.insertText');
      state.keyEvents.push(args);
      return {};
    }
    throw new Error(`Unexpected CDP command: ${method}`);
  };
  return state;
}
