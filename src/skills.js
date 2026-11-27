import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { home, root, fail } from './config.js';
import { inputs, validate, validateAction } from './actions.js';

const namePattern = /^[a-z][a-z0-9-]{0,59}$/;
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const skillOps = new Set([
  'snapshot','read','get','is','find','wait','click','dblclick','type','fill','press','keyboard',
  'hover','focus','check','uncheck','select','scroll','scrollintoview','navigate','back','forward',
  'reload','frame','frame_main','keep_live','dialog','console','errors','handoff'
]);
const selectors = new Set([
  'click','dblclick','type','fill','hover','focus','check','uncheck','select','scrollintoview'
]);
function load(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 32768) throw fail('Expected a regular YAML file under 32 KiB');
  const doc = parseDocument(readFileSync(path, 'utf8'), { schema: 'core' });
  if (doc.errors.length || doc.warnings.length) throw fail('Invalid skill YAML');
  const skill = doc.toJS({ maxAliasCount: 0 });
  if (!skill || Object.keys(skill).some(key => !['name','version','description','steps'].includes(key)) ||
      !namePattern.test(skill.name) || typeof skill.name !== 'string' || !versionPattern.test(skill.version) ||
      typeof skill.description !== 'string' || skill.description.length > 300 ||
      !Array.isArray(skill.steps) || !skill.steps.length || skill.steps.length > 40) throw fail('Invalid skill manifest');
  for (const step of skill.steps) {
    if (!step || Object.keys(step).length !== 1) throw fail('Expected one command per skill step');
    const [op, args] = Object.entries(step)[0];
    if (!skillOps.has(op)) throw fail(`Unsupported skill step: ${op}`);
    const properties = { ...inputs[op] };
    if (selectors.has(op)) {
      delete properties.ref;
      properties.role = { type: 'string', minLength: 1, maxLength: 40 };
      properties.name = { type: 'string', maxLength: 240 };
    }
    if (selectors.has(op)) {
      validate(properties, args);
      const resolved = { ...args, ref: 'resolved-at-runtime' };
      delete resolved.role;
      delete resolved.name;
      validateAction(op, resolved);
    } else validateAction(op, args);
  }
  return skill;
}
export function catalog() {
  const skills = new Map();
  for (const dir of [join(root, 'skills'), join(home, 'skills')]) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter(name => /\.ya?ml$/.test(name)).sort()) {
      const skill = load(join(dir, file)), key = `${skill.name}@${skill.version}`;
      if (skills.has(key)) throw fail(`Duplicate skill: ${key}`);
      skills.set(key, skill);
    }
  }
  return skills;
}
export function listSkills() {
  return [...catalog()].map(([id, { description, steps }]) => ({ id, description, steps: steps.length }));
}
export async function runSkill(call, session, id) {
  const skill = catalog().get(id);
  if (!skill) throw fail('Unknown skill version; list installed skills first');
  let result;
  for (const [index, step] of skill.steps.entries()) {
    const [op, template] = Object.entries(step)[0];
    const args = { ...template };
    try {
      if (selectors.has(op)) {
        const { nodes } = await call('snapshot', session);
        const matches = nodes.filter(node => node.role === args.role && node.name === args.name && !node.disabled);
        if (matches.length !== 1) throw fail(`Expected a single matching element; found ${matches.length}`);
        delete args.role; delete args.name;
        args.ref = matches[0].ref;
      }
      result = await call(op, session, args);
    } catch (error) { throw fail(`${id} step ${index + 1} (${op}): ${error.message}`, error.status); }
  }
  return { skill: id, steps: skill.steps.length, result };
}
