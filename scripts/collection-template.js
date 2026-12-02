// Shared by the real-browser acceptance runner and its deterministic protocol regression test.
export function collectionTemplate({ fallback = false } = {}) {
  return [
    { action: 'click' },
    ...(fallback
      ? [{ action: 'wait', args: { condition: 'selector', value: '#paragraph', minChars: 20, timeout: 3000 } }]
      : [{ action: 'wait', args: { condition: 'network', expect: [{ match: '/api/detail', count: 1 }, { match: '/api/comments', count: 1 }], timeout: 3000 } }]),
    { action: 'wait', args: { condition: 'selector', value: '#comments', minChars: 12, timeout: 3000 } },
    ...(fallback ? [] : [{ action: 'capture', args: { match: ['/api/detail', '/api/comments'], max: 2 } }]),
    { action: 'get', args: { kind: 'text', selector: '#detail', maxChars: 800 } },
    { action: 'back' }
  ];
}
