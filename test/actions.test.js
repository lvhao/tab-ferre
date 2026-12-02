import assert from 'node:assert/strict';
import test from 'node:test';
import {
  descriptions, inputs, schema, selectorActions, skillActions, validate, validateAction, validateSchema
} from '../src/actions.js';
import { elementActions } from '../extension/managed-tabs.js';

test('the action catalog keeps MCP, skills and extension surfaces in sync', () => {
  for (const name of Object.keys(inputs))
    assert.equal(typeof descriptions[name], 'string', `missing description: ${name}`);
  for (const name of Object.keys(descriptions))
    assert.ok(Object.hasOwn(inputs, name), `description without schema: ${name}`);
  for (const name of skillActions)
    assert.ok(Object.hasOwn(inputs, name), `unknown skill action: ${name}`);
  for (const name of selectorActions)
    assert.ok(skillActions.has(name), `selector action is not skill-capable: ${name}`);
  for (const name of elementActions)
    assert.ok(Object.hasOwn(inputs, name), `extension action is not in the catalog: ${name}`);
});

test('schema keeps optional properties out of required and remains valid JSON Schema', () => {
  const result = schema({ session:{ type:'string' }, ...inputs.screenshot });
  assert.deepEqual(result.required, ['session']);
  assert.equal(result.additionalProperties, false);
  assert.equal(result.properties.session.type, 'string');
  assert.equal(result.properties.full.type, 'boolean');
  assert.equal(result.properties.format.enum.includes('png'), true);
  assert.equal(Object.hasOwn(result.properties, 'optional'), false);
  assert.deepEqual(validateSchema(result, { session:'session' }), { session:'session' });
});

test('validation rejects missing, unknown, malformed and out-of-range values', () => {
  assert.throws(() => validateAction('wait', { condition:'time' }), /requires value/);
  assert.throws(() => validate(inputs.wait, { condition:'invalid' }), /Invalid condition/);
  assert.throws(() => validate(inputs.wait, { condition:'time', value:'10', extra:true }), /Unexpected arguments/);
  assert.throws(() => validate(inputs.screenshot, { quality:0 }), /Invalid quality/);
  assert.throws(() => validate(inputs.keep_live, { enabled:'yes' }), /Invalid enabled/);
  assert.throws(() => validate(inputs.select, { ref:'r', values:['a', 2] }), /Invalid values/);
  assert.deepEqual(validateAction('snapshot', { frames:'top' }), { frames:'top' });
  assert.throws(() => validateAction('snapshot', { frames:'side' }), /Invalid frames/);
});

test('action constraints validate cross-field requirements', () => {
  assert.deepEqual(validateAction('get', { kind:'url' }), { kind:'url' });
  assert.deepEqual(validateAction('get', { kind:'text',selector:'main' }), { kind:'text',selector:'main' });
  assert.throws(() => validateAction('get', { kind:'attr', ref:'r' }), /attribute/);
  assert.throws(() => validateAction('get', { kind:'text',ref:'r',selector:'main' }), /ref or selector/);
  assert.throws(() => validateAction('find', { by:'role', value:'button', action:'fill' }), /requires text/);
  assert.throws(() => validateAction('wait', { condition:'time', value:'later' }), /0-10000/);
  assert.throws(() => validateAction('select', { ref:'r' }), /value or values/);
  assert.throws(() => validateAction('scroll', {}), /dy or dx/);
  assert.throws(() => validateAction('mouse', { action:'move', x:1 }), /requires y/);
  assert.throws(() => validateAction('set', { setting:'viewport', width:800 }), /requires height/);
  assert.deepEqual(validateAction('set', { setting:'offline', value:'on' }), { setting:'offline', value:'on' });
  assert.deepEqual(validateAction('wait', {
    condition:'ref', value:'r', state:'visible'
  }), { condition:'ref', value:'r', state:'visible' });
});

test('bounded batch, adaptive waits and compact extraction validate before the first click', () => {
  const request = { items: ['r1', { ref: 'r2' }], steps: [
    { action: 'click' },
    { action: 'wait', args: { condition: 'network', expect: [{ match: '/detail/' }, { match: '/comments/', count: 1 }] } },
    { action: 'capture', args: { match: ['/detail/', '/comments/'] } },
    { action: 'get', args: { kind: 'text', selector: '.detail', maxChars: 1200 } },
    { action: 'back' }
  ], options: { jitterMs: [100, 300], pauseEvery: 10, pauseMs: [1500, 2500] } };
  assert.deepEqual(validateAction('batch', request), request);
  assert.deepEqual(validateSchema(schema(inputs.batch), request), request);
  assert.throws(() => validateAction('batch', { ...request, items: Array(51).fill('r') }), /Invalid items/);
  assert.throws(() => validateAction('batch', { ...request, steps: [{ action: 'batch' }] }), /Invalid steps/);
  assert.throws(() => validateAction('batch', { ...request, steps: [{ action: 'click', args: { new_tab: true } }] }), /Unexpected/);
  assert.throws(() => validateAction('batch', { ...request, steps: [{ action: 'click', args: { modifiers: 'Control' } }] }), /Unexpected/);
  assert.deepEqual(validateAction('batch', { ...request, steps: [{ action: 'capture', args: { match: ['/api/'], max: 100 } }] }).steps[0].args.max, 100);
  assert.throws(() => validateAction('batch', { ...request, steps: [{ action: 'capture', args: { max: 101 } }] }), /Invalid batch step 1 max/);
  assert.throws(() => validateAction('batch', { ...request, options: { jitterMs: [300, 100] } }), /min <= max/);
  assert.throws(() => validateAction('batch', { ...request, steps: [{ action: 'wait', args: { condition: 'network', match: '[' } }] }), /regular expression/);
  assert.throws(() => validateAction('network', { op: 'start' }), /requires match/);
  assert.throws(() => validateAction('wait', { condition: 'network' }), /requires match or expect/);
  assert.throws(() => validateAction('get', { kind: 'text', selector: 'main', maxChars: 0 }), /Invalid maxChars/);
  assert.deepEqual(validateAction('read', { selector: '.detail', maxChars: 100 }), { selector: '.detail', maxChars: 100 });
  assert.deepEqual(validateAction('wait', { condition: 'selector', value: '.detail', minChars: 10 }), { condition: 'selector', value: '.detail', minChars: 10 });
});
