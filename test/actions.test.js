import assert from 'node:assert/strict';
import test from 'node:test';
import {
  descriptions, details, inputs, schema, selectorActions, skillActions, validate, validateAction, validateSchema
} from '../src/actions.js';
import { elementActions } from '../extension/managed-tabs.js';

test('the action catalog keeps MCP, skills and extension surfaces in sync', () => {
  for (const name of Object.keys(inputs)) {
    assert.equal(typeof descriptions[name], 'string', `missing description: ${name}`);
    assert.equal(typeof details[name], 'string', `missing details: ${name}`);
  }
  for (const name of Object.keys(descriptions))
    assert.ok(Object.hasOwn(inputs, name), `description without schema: ${name}`);
  for (const name of Object.keys(details))
    assert.ok(Object.hasOwn(inputs, name), `details without schema: ${name}`);
  for (const name of skillActions)
    assert.ok(Object.hasOwn(inputs, name), `unknown skill action: ${name}`);
  for (const name of selectorActions)
    assert.ok(skillActions.has(name), `selector action is not skill-capable: ${name}`);
  for (const name of elementActions)
    assert.ok(Object.hasOwn(inputs, name), `extension action is not in the catalog: ${name}`);
});

test('tool summaries stay short and details carry the reference text', () => {
  const exempt = new Set(['open', 'extract', 'snapshot', 'run', 'workflow']);
  for (const [name, summary] of Object.entries(descriptions)) {
    assert.ok(summary.length <= (exempt.has(name) ? 800 : 300), `${name} summary is ${summary.length} characters`);
    assert.ok(details[name].length >= summary.length, `${name} details are shorter than its summary`);
  }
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

test('extract validates field names, kinds, attributes and required subsets', () => {
  const fields = {
    title:{ selector:'a.title', kind:'text' },
    href:{ selector:'a.title', kind:'attr', attribute:'href' }
  };
  assert.deepEqual(validateAction('extract', { root:'section', fields }), { root:'section', fields });
  assert.deepEqual(validateAction('extract', { root:'section', fields, limit:100, frames:'top', required:['title'] }),
    { root:'section', fields, limit:100, frames:'top', required:['title'] });
  assert.throws(() => validateAction('extract', { root:'section', fields, limit:101 }), /Invalid limit/);
  assert.throws(() => validateAction('extract', { root:'section', fields, limit:0 }), /Invalid limit/);
  assert.throws(() => validateAction('extract', { root:'section', fields:{}, }), /Invalid fields/);
  const eleven = Object.fromEntries(Array.from({ length:11 }, (_, index) =>
    [`f${index}`, { selector:'.v', kind:'text' }]));
  assert.throws(() => validateAction('extract', { root:'section', fields:eleven }), /Invalid fields/);
  assert.throws(() => validateAction('extract', { root:'section', fields:{ href:{ selector:'a', kind:'attr' } } }),
    /requires attribute/);
  assert.throws(() => validateAction('extract', {
    root:'section', fields:{ title:{ selector:'a', kind:'text', attribute:'href' } }
  }), /does not take attribute/);
  assert.throws(() => validateAction('extract', {
    root:'section', fields:{ href:{ selector:'a', kind:'attr', attribute:'value' } }
  }), /Invalid fields/);
  assert.throws(() => validateAction('extract', { root:'section', fields:{ valid:{ selector:'a', kind:'text' } } }),
    /Invalid field name/);
  assert.throws(() => validateAction('extract', { root:'section', fields:{ 'bad name':{ selector:'a', kind:'text' } } }),
    /Invalid field name/);
  assert.throws(() => validateAction('extract', { root:'section', fields:{ ['__proto__']:{ selector:'a', kind:'text' } } }),
    /Invalid field name/);
  assert.throws(() => validateAction('extract', { root:'section', fields:{ rawHrefs:{ selector:'a', kind:'text' } } }),
    /Invalid field name/, 'the internal raw sibling name cannot be used as a field');
  assert.throws(() => validateAction('extract', { root:'section', fields, required:['missing'] }),
    /not in fields/);
  assert.throws(() => validateAction('extract', { root:'section', fields, required:['title', 'title'] }), /unique/);
  assert.throws(() => validateAction('extract', { root:'section', fields, frames:'side' }), /Invalid frames/);
});

test('snapshot include only accepts href and src', () => {
  assert.deepEqual(validateAction('snapshot', { include:['href', 'src'] }), { include:['href', 'src'] });
  assert.throws(() => validateAction('snapshot', { include:['href', 'value'] }), /Invalid include/);
  assert.throws(() => validateAction('snapshot', { include:[] }), /Invalid include/);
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

test('download requires a ref and accepts an optional file name and timeout', () => {
  assert.deepEqual(validateAction('download', { ref: 'r1' }), { ref: 'r1' });
  assert.deepEqual(validateAction('download', { ref: 'r1', path: 'report.pdf', timeout: 120000 }),
    { ref: 'r1', path: 'report.pdf', timeout: 120000 });
  assert.deepEqual(schema(inputs.download).required, ['ref']);
});

test('download rejects missing, extra and out-of-range arguments', () => {
  assert.throws(() => validateAction('download', {}), error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('download', { ref: 'r1', extra: true }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('download', { ref: 'r1', timeout: 999 }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('download', { ref: 'r1', timeout: 120001 }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('download', { ref: 'r1', timeout: 1.5 }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('download', { ref: 'r1', path: '' }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('download', { ref: 'r1', path: 'x'.repeat(201) }),
    error => error.code === 'INVALID_REQUEST');
});

test('upload takes a ref or a selector plus one to many file paths', () => {
  assert.deepEqual(validateAction('upload', { ref: 'r1', files: ['cv.pdf'] }), { ref: 'r1', files: ['cv.pdf'] });
  assert.deepEqual(validateAction('upload', { selector: 'input[type=file]', files: ['a', 'b'] }),
    { selector: 'input[type=file]', files: ['a', 'b'] });
  assert.deepEqual(schema(inputs.upload).required, ['files']);
  assert.equal(schema(inputs.upload).properties.files.minItems, 1);
});

test('upload rejects a missing target, both targets and malformed file lists', () => {
  assert.throws(() => validateAction('upload', { files: ['a'] }), /ref or selector/);
  assert.throws(() => validateAction('upload', { ref: 'r1', selector: '#f', files: ['a'] }),
    /ref or selector/);
  assert.throws(() => validateAction('upload', { ref: 'r1', files: [] }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('upload', { ref: 'r1', files: [''] }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('upload', { ref: 'r1', files: [1] }),
    error => error.code === 'INVALID_REQUEST');
  assert.throws(() => validateAction('upload', { ref: 'r1', files: ['a'], extra: true }),
    error => error.code === 'INVALID_REQUEST');
});
