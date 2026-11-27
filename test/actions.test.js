import assert from 'node:assert/strict';
import test from 'node:test';
import { inputs, schema, validate, validateAction, validateSchema } from '../src/actions.js';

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
