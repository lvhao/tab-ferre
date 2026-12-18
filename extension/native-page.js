import { codeFor, codes, TabError } from './errors.js';
import { classifyChallenge, isHighRisk } from './policy.js';
import { NativeInput } from './input.js';
import { createRhythm } from './humanize.js';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const trim = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
const fullName = node => String(node.name?.value ?? '');
const role = node => node.role?.value === 'StaticText' ? 'text' : node.role?.value || '';
const name = node => trim(fullName(node));
const properties = node => Object.fromEntries((node.properties || []).map(item => [item.name, item.value?.value]));
const stale = () => new Error('Stale or disabled ref; take a fresh snapshot');
const interactiveRoles = new Set([
  'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab',
  'textbox', 'treeitem'
]);
const frameRoles = new Set(['Iframe', 'iframe', 'IframePresentational']);
// A single snapshot may attach at most 64 KiB of href/src values; later values are dropped
// and the snapshot is flagged instead of growing the response without a bound.
const snapshotLinkBudget = 64 * 1024;

// Query parameters that carry credentials or signed access. The extension is a separate
// bundle and must not import the host's src/redact.js, so this is a deliberate copy of
// `sensitiveKey`'s three layers (segment, complete key, suffix) plus its metadata exemptions.
// Any change here must be made in src/redact.js too; test/snapshot-links.test.js compares both
// implementations over one key corpus.
const sensitiveParamSegments = new Set([
  'auth', 'authorization', 'authtoken', 'sessionid', 'sessiontoken',
  'phpsessid', 'jsessionid', 'csrf', 'xsrf', 'apikey', 'accesskey', 'secret', 'clientsecret',
  'privatekey', 'password', 'passwd', 'pwd', 'passcode', 'credential', 'credentials', 'otp',
  'totp', 'cvv', 'cvc', 'jwt', 'bearer', 'cookie', 'nonce', 'signature', 'sign'
]);
// Complete keys that are credentials even though their words are generic. `code`, `state`,
// `session` and `key` only match as a whole key, so `statusCode`, `oauth_state`,
// `sessionCount` and `sortKey` keep their values.
const sensitiveParamKeys = new Set([
  ...sensitiveParamSegments,
  'token', 'tokens', 'code', 'state', 'session', 'session_id', 'sid', 'sig', 'key', 'sso',
  'ticket', 'ticket_id', 'api_key', 'access_key', 'access_key_id', 'accesskeyid',
  'aws_access_key_id', 'awsaccesskeyid', 'accesskey', 'private_key', 'session_key',
  'encryption_key', 'signing_key', 'master_key', 'verification_code', 'mfa_code',
  'security_code', 'oauth_state', 'token_value', 'token_string', 'token_hash',
  'token_secret', 'token_key', 'connect_sid'
]);
const sensitiveParamSuffixes = [
  'token', 'tokens', 'secret', 'passwd', 'pwd', 'passcode', 'sessionid', 'signature',
  'credential', 'apikey', 'accesskey', 'privatekey', 'oauth'
];
// Metadata keys describe a credential instead of carrying one (`hasSecret`, `tokenCount`).
const metadataParamKeys = new Set([
  'has_secret', 'hassecret', 'has_token', 'hastoken', 'contains_secret', 'containssecret',
  'contains_token', 'containstoken', 'secret_count', 'secretcount', 'token_count',
  'tokencount', 'token_type', 'tokentype', 'secret_detected', 'secretdetected'
]);
const metadataParamPrefixes = ['has_', 'contains_'];
const metadataParamSuffixes = [
  '_count', '_type', '_status', '_enabled', '_present', '_detected', '_required', '_length',
  '_expiry', '_expires', '_expires_at', '_ttl', '_age', '_size'
];
const tokenValueFollowers = new Set(['value', 'string', 'hash', 'secret', 'key']);
// `sessions`/`codes`/`keys` are protocol plurals, not credentials; `sids` still hits.
const nonPluralGenericKeys = new Set(['session', 'key', 'code', 'state', 'ticket', 'sig', 'sso']);

// Read-only view of the key lists above, in the same shape as the host's `redactionKeys`.
// The extension cannot import src/redact.js, so this is the copy the parity test compares
// against it: a key added on one side alone makes the two arrays differ and fails the test.
const sortedKeys = values => Object.freeze([...values].sort());
export const extensionRedactionKeys = Object.freeze({
  strongSegments: sortedKeys(sensitiveParamSegments),
  exactKeys: sortedKeys(sensitiveParamKeys),
  sensitiveSuffixes: sortedKeys(sensitiveParamSuffixes),
  metadataKeys: sortedKeys(metadataParamKeys),
  metadataPrefixes: sortedKeys(metadataParamPrefixes),
  metadataSuffixes: sortedKeys(metadataParamSuffixes),
  tokenValueFollowers: sortedKeys(tokenValueFollowers),
  nonPluralGenericKeys: sortedKeys(nonPluralGenericKeys)
});

const singularForms = form => {
  const out = [form];
  if (form.endsWith('es')) out.push(form.slice(0, -2));
  if (form.endsWith('s')) out.push(form.slice(0, -1));
  return out;
};
// Same normalisation as the host: camelCase boundaries become separators, array indices and
// trailing numeric segments are dropped, then the name is split into segments.
function paramParts(name) {
  const normalised = String(name ?? '')
    .replace(/\[\d*\]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  const segments = normalised.split(/[^a-z0-9]+/).filter(Boolean);
  while (segments.length > 1 && /^\d+$/.test(segments[segments.length - 1])) segments.pop();
  return { segments, snake: segments.join('_'), joined: segments.join('') };
}
function isMetadataParam(snake, joined) {
  if (metadataParamKeys.has(snake) || metadataParamKeys.has(joined)) return true;
  if (sensitiveParamKeys.has(snake) || sensitiveParamKeys.has(joined)) return false;
  for (const form of singularForms(snake)) {
    if (metadataParamKeys.has(form)) return true;
    if (sensitiveParamKeys.has(form)) continue;
    if (metadataParamPrefixes.some(prefix => form.startsWith(prefix))) return true;
    if (metadataParamSuffixes.some(suffix => form.endsWith(suffix))) return true;
  }
  return false;
}
const isStrongParamSegment = segment => sensitiveParamSegments.has(segment) ||
  (segment.length > 1 && segment.endsWith('s') && sensitiveParamSegments.has(segment.slice(0, -1)));
const isNonPluralGeneric = segments => segments.length === 1 &&
  singularForms(segments[0]).some(form => nonPluralGenericKeys.has(form));
const hasSensitiveParamSuffix = form => sensitiveParamSuffixes.some(suffix => form.endsWith(suffix));

export function sensitiveQueryParam(name) {
  const { segments, snake, joined } = paramParts(name);
  if (!segments.length) return false;
  if (isMetadataParam(snake, joined)) return false;
  if (segments.some(isStrongParamSegment)) return true;
  if (sensitiveParamKeys.has(snake) || sensitiveParamKeys.has(joined)) return true;
  if (!isNonPluralGeneric(segments) &&
    (singularForms(snake).some(form => sensitiveParamKeys.has(form)) ||
      singularForms(joined).some(form => sensitiveParamKeys.has(form)))) return true;
  if (hasSensitiveParamSuffix(joined)) return true;
  if (singularForms(joined).some(hasSensitiveParamSuffix)) return true;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if ((segments[i] === 'token' || segments[i] === 'tokens') &&
      tokenValueFollowers.has(segments[i + 1])) return true;
  }
  return false;
}

// Mirrors the host's redactParams: iterate the pairs instead of a Set of names, so a repeated
// parameter keeps its position and count (`?token=A&token=B` becomes two `token=redacted`
// pairs) and the rebuilt query is byte-identical to what src/redact.js produces.
function redactParams(params) {
  let changed = false;
  const next = new URLSearchParams();
  for (const [name, value] of params) {
    if (sensitiveQueryParam(name)) {
      next.append(name, 'redacted');
      changed = true;
    } else next.append(name, value);
  }
  return { changed, query: next.toString() };
}
// OAuth implicit flows and some signed links put credentials in the fragment. A hash with a
// query (`#/route?code=...`) keeps its route and redacts the pairs after the first `?`; a hash
// that starts with key=value pairs is all parameters. Anything else — a plain anchor or a
// path-style `#/route/access_token=...` — is left alone, exactly like the host's redactUrl:
// guessing that a path segment is a credential would corrupt the route.
function redactHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) return hash;
  const split = raw.indexOf('?');
  let route = '';
  let source = raw;
  if (split >= 0) {
    route = raw.slice(0, split);
    source = raw.slice(split + 1);
  } else if (!/^[^/?#]+=/.test(raw)) return hash;
  const params = new URLSearchParams(source);
  const { changed, query } = redactParams(params);
  if (!changed) return hash;
  return `#${route}${route ? '?' : ''}${query}`;
}

// The one public URL sanitizer: extract and snapshot both use it. It keeps absolute HTTP(S)
// URLs, strips credentials, redacts token/auth query and hash parameters and only then
// truncates to 2048 characters, so a cut can never leave half a token behind.
// javascript:/data: values and unparsable input become null. Credentials embedded in a path
// segment cannot be told apart from ordinary path text without site knowledge; C7/C9 own that
// broader URL policy.
export function sanitizeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  url.username = '';
  url.password = '';
  const { changed, query } = redactParams(url.searchParams);
  if (changed) url.search = query;
  const hash = redactHash(url.hash);
  if (hash !== url.hash) url.hash = hash;
  return url.href.slice(0, 2048);
}
function normalizeSnapshotArgs(publish, options) {
  if (publish && typeof publish === 'object')
    return { publish: publish.publish !== false && options !== false, options: publish };
  if (options && typeof options === 'object') return { publish: publish !== false, options };
  return { publish: publish !== false, options: {} };
}

function safeUrl(value) {
  try {
    const url = new URL(String(value));
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return String(value ?? '').slice(0, 4096);
  }
}

function frameOrigin(frame, inherited) {
  try {
    const origin = new URL(frame.url).origin;
    if (origin !== 'null') return origin;
  } catch {}
  const declared = String(frame.securityOrigin || '');
  if (declared && declared !== 'null') return declared;
  return inherited;
}

function compareText(actual, expected, exact = false) {
  const left = String(actual ?? '').replace(/\s+/g, ' ').trim();
  const right = String(expected ?? '').replace(/\s+/g, ' ').trim();
  return exact ? left === right : left.toLocaleLowerCase().includes(right.toLocaleLowerCase());
}

function bounded(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.floor(number))) : fallback;
}

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })
  ]).finally(() => clearTimeout(timer));
}

// Runs in a dedicated isolated world. Only this fixed function and validated
// arguments cross the CDP boundary; callers cannot supply JavaScript.
async function elementAction(action, args, origin) {
  const node = this;
  if (location.origin !== origin || node.ownerDocument !== document || !node.isConnected || node.nodeType !== 1)
    throw new Error('Stale or disabled ref; take a fresh snapshot');

  const win = node.ownerDocument.defaultView;
  const attr = (name, limit = 240) => {
    const value = node.getAttribute(name);
    return value === null ? '' : String(value).slice(0, limit);
  };
  const textOf = (limit = 240) => String(node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const sensitive = () => {
    if (!node.matches('input,textarea')) return false;
    const type = node.matches('input') ? attr('type').toLowerCase() : '';
    const autocomplete = attr('autocomplete').toLowerCase().split(/\s+/);
    return type === 'password' || autocomplete.some(value =>
      value === 'one-time-code' || value === 'current-password' || value === 'new-password' ||
      value.startsWith('cc-'));
  };
  const protectedContent = () => sensitive() || node.matches('input[type=file]');
  const isDisabled = () => {
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.matches?.(':disabled,[aria-disabled="true"]')) return true;
    }
    return false;
  };
  const isChecked = () => typeof node.checked === 'boolean' ? node.checked :
    node.hasAttribute('aria-checked') ? node.getAttribute('aria-checked') === 'true' : null;
  const visibleState = () => {
    let display = win.getComputedStyle(node).display || 'inline', visibility = 'visible', opacity = '1';
    let hidden = false, hiddenByDisplay = false, inViewport = false;
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true') hidden = true;
      if (parent.nodeType === 1) {
        const style = win.getComputedStyle(parent);
        if (style.display === 'none') hiddenByDisplay = true;
        if (style.visibility !== 'visible') visibility = style.visibility;
        const nextOpacity = style.opacity === '' ? 1 : Number(style.opacity);
        opacity = String(Math.min(Number(opacity), Number.isFinite(nextOpacity) ? nextOpacity : 1));
      }
    }
    for (const rect of node.getClientRects()) {
      if (rect.right > 0 && rect.bottom > 0 && rect.left < win.innerWidth && rect.top < win.innerHeight) inViewport = true;
    }
    return {
      visible: !hidden && !hiddenByDisplay && visibility === 'visible' && Number(opacity) > 0 && node.getClientRects().length > 0,
      display: hiddenByDisplay ? 'none' : display, visibility, opacity, inViewport
    };
  };
  const ensureVisible = () => {
    if (!visibleState().visible) throw new Error('Element is not rendered; take a fresh snapshot');
  };
  const ensureEnabled = () => {
    if (isDisabled()) throw new Error('Stale or disabled ref; take a fresh snapshot');
  };
  const safeNavigation = () => {
    if (node.matches('input[type=file]')) throw new Error('File inputs require human control');
    const link = node.closest('a[href]');
    if (link) {
      const url = new URL(link.href, location.href);
      // Some sites use an empty JavaScript URL on anchors with click handlers.
      const noop = /^javascript:\s*(?:;\s*|void\s*\(\s*0\s*\)\s*;?\s*)$/i.test(url.href);
      if (link.hasAttribute('download') || (!noop && (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin)))
        throw new Error('External navigation or download requires human control');
    }
    if (node.form) {
      if (new URL(node.formAction || node.form.action, location.href).origin !== origin)
        throw new Error('External form submission requires human control');
    }
  };
  const contains = target => {
    for (let parent = target; parent; parent = parent.parentElement || parent.getRootNode().host)
      if (parent === node) return true;
    return false;
  };
  const hit = (random = false, jitter = null) => {
    node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    let point;
    for (const rect of node.getClientRects()) {
      const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
      const right = Math.min(win.innerWidth, rect.right), bottom = Math.min(win.innerHeight, rect.bottom);
      if (right <= left || bottom <= top) continue;
      const candidates = [];
      if (random) {
        // A small jitter around the center: enough to avoid a fixed signature without
        // drifting onto a nested control that sits near the element's edge. The offset
        // arrives from the seeded rhythm so a pinned seed reproduces the landing point;
        // the page only falls back to its own draw when no offset was supplied.
        const jitterX = Math.min(14, (right - left) * 0.3), jitterY = Math.min(8, (bottom - top) * 0.3);
        if (Number.isFinite(jitter?.x) && Number.isFinite(jitter?.y)) {
          const offsetX = Math.max(-1, Math.min(1, jitter.x)), offsetY = Math.max(-1, Math.min(1, jitter.y));
          candidates.push([(left + right) / 2 + offsetX * jitterX, (top + bottom) / 2 + offsetY * jitterY]);
        } else {
          for (let attempt = 0; attempt < 6; attempt++)
            candidates.push([
              (left + right) / 2 + (Math.random() * 2 - 1) * jitterX,
              (top + bottom) / 2 + (Math.random() * 2 - 1) * jitterY
            ]);
        }
      }
      candidates.push([(left + right) / 2, (top + bottom) / 2], [left + 1, top + 1], [right - 1, bottom - 1]);
      for (const [x, y] of candidates) {
        let found = document.elementFromPoint(x, y);
        while (found?.shadowRoot) {
          const inner = found.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === found) break;
          found = inner;
        }
        if (contains(found)) { point = { x, y, width: right - left, height: bottom - top }; break; }
      }
      if (point) break;
    }
    if (!point) throw new Error('Element is covered or outside the viewport; take a fresh snapshot before retrying');
    return point;
  };
  const editable = () => node.matches(
    'textarea,input:not([type]),input:is([type=text],[type=search],[type=email],[type=url],[type=tel],[type=number])'
  ) && !node.readOnly;
  const dispatchInput = () => {
    node.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
    node.dispatchEvent(new win.Event('change', { bubbles: true }));
  };

  if (action === 'options') {
    if (node.tagName !== 'SELECT') return {};
    return {
      options: Array.from(node.options).slice(0, 24).map(option => ({
        name: String(option.label).slice(0, 240), value: option.value.slice(0, 240), selected: option.selected,
        disabled: option.disabled || option.parentElement.matches('optgroup:disabled')
      })),
      ...(node.options.length > 24 && { moreOptions: true })
    };
  }

  if (action === 'match') {
    const locator = args.locator || {};
    const values = {
      text: textOf(4096),
      label: Array.from(node.labels || [], label => String(label.innerText ?? label.textContent ?? '')).join(' ').replace(/\s+/g, ' ').trim().slice(0, 4096),
      placeholder: attr('placeholder', 4096),
      alt: attr('alt', 4096),
      title: attr('title', 4096),
      testid: attr('data-testid', 4096) || attr('data-test', 4096) || attr('testid', 4096),
      role: attr('role', 240)
    };
    const exact = locator.exact === true;
    const equal = (left, right) => {
      const a = String(left ?? '').replace(/\s+/g, ' ').trim();
      const b = String(right ?? '').replace(/\s+/g, ' ').trim();
      return exact ? a === b : a.toLocaleLowerCase().includes(b.toLocaleLowerCase());
    };
    const matches = {};
    for (const key of ['text', 'label', 'placeholder', 'alt', 'title', 'testid']) {
      if (typeof locator[key] === 'string') matches[key] = equal(values[key], locator[key]);
    }
    return { matches, values };
  }

  if (action === 'login_profile') {
    // Read-only shape for login-form detection. Values are never read: only the attributes
    // that identify a control, so a username or password typed by the person cannot leak.
    const form = node.form || node.closest('form');
    const forms = form ? Array.from(form.ownerDocument.querySelectorAll('form')) : [];
    const type = node.tagName === 'INPUT' ? String(node.type || '').toLowerCase() : '';
    const buttonType = node.tagName === 'BUTTON' ? String(node.type || 'submit').toLowerCase() : '';
    return {
      tag: String(node.tagName || '').toLowerCase(),
      type,
      autocomplete: attr('autocomplete').toLowerCase(),
      name: attr('name') || node.id || '',
      placeholder: attr('placeholder'),
      text: textOf(80),
      formIndex: form ? forms.indexOf(form) : -1,
      method: form ? String(form.getAttribute('method') || 'get').toLowerCase() : '',
      visible: visibleState().visible,
      enabled: !isDisabled(),
      readonly: node.readOnly === true,
      submitLike: type === 'submit' || buttonType === 'submit',
      order: 0
    };
  }

  if (action === 'secret_guard') {
    ensureEnabled();
    // Only a top-frame password input may receive a vault secret. The host already matched
    // the grant to the tab origin; this check is about the element itself.
    if (node.tagName !== 'INPUT' || String(node.type || '').toLowerCase() !== 'password')
      throw new Error('Sensitive input requires human control');
    if (!node.isConnected) throw new Error('Stale or disabled ref; take a fresh snapshot');
    if (node.readOnly === true || node.disabled === true || isDisabled())
      throw new Error('Sensitive input is read-only or disabled');
    return { ok: true, length: String(node.value ?? '').length };
  }

  if (action === 'secret_clear') {
    ensureEnabled();
    if (node.tagName !== 'INPUT' || String(node.type || '').toLowerCase() !== 'password')
      throw new Error('Sensitive input requires human control');
    if (!node.isConnected) throw new Error('Stale or disabled ref; take a fresh snapshot');
    if (node.readOnly === true || node.disabled === true || isDisabled())
      throw new Error('Sensitive input is read-only or disabled');
    // Clear through the prototype setter so a page override cannot veto the reset; the
    // secret itself never comes back out, only its length for the read-back check.
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(node, '');
    dispatchInput();
    return { ok: true, length: 0 };
  }

  if (action === 'guard') {
    ensureEnabled();
    if (sensitive()) throw new Error('Sensitive input requires human control');
    if (!editable()) throw new Error('Ref is not an editable text field');
    return { ok: true };
  }

  if (action === 'state') {
    return { attached: true, ...visibleState(), enabled: !isDisabled(), checked: isChecked() };
  }

  if (action === 'inspect') {
    const kind = String(args.kind || 'text');
    const limit = Math.min(50000, Math.max(1, Number(args.maxLength) || 20000));
    if (kind === 'box') {
      const rect = node.getBoundingClientRect();
      return {
        kind, value: {
          x: rect.x, y: rect.y, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
          width: rect.width, height: rect.height
        }, ...visibleState()
      };
    }
    if (kind === 'styles') {
      const allowed = [
        'display', 'visibility', 'opacity', 'position', 'color', 'background-color', 'font-family', 'font-size',
        'font-weight', 'line-height', 'text-align', 'overflow', 'cursor', 'pointer-events', 'z-index'
      ];
      const requested = Array.isArray(args.styles) ? args.styles.filter(item => allowed.includes(item)).slice(0, allowed.length) : allowed;
      const computed = win.getComputedStyle(node), value = {};
      for (const property of requested) value[property] = computed.getPropertyValue(property).slice(0, 512);
      return { kind, value };
    }
    if (kind === 'visibility') return { kind, value: visibleState() };
    if (kind === 'enabled') return { kind, value: !isDisabled() };
    if (kind === 'checked') return { kind, value: isChecked() };
    if (kind === 'count') return { kind, value: 1 + node.querySelectorAll('*').length };
    if (protectedContent() && ['text', 'html', 'value'].includes(kind))
      throw new Error('Sensitive input content requires human control');
    if (kind === 'text') {
      const value = textOf(limit);
      return { kind, value, truncated: value.length >= limit };
    }
    if (kind === 'html') {
      const clone = node.cloneNode(true);
      for (const field of clone.matches?.('input,textarea') ? [clone] : Array.from(clone.querySelectorAll?.('input,textarea') || [])) {
        const type = String(field.getAttribute('type') || '').toLowerCase();
        const autocomplete = String(field.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
        if (type === 'file' || type === 'password' || autocomplete.some(value =>
          value === 'one-time-code' || value === 'current-password' || value === 'new-password' ||
          value.startsWith('cc-'))) {
          field.setAttribute('value', '[redacted]');
          if (field.tagName === 'TEXTAREA') field.textContent = '[redacted]';
        }
      }
      const value = String(clone.outerHTML || '').slice(0, limit);
      return { kind, value, truncated: String(clone.outerHTML || '').length > limit };
    }
    if (kind === 'value') {
      let value = node.value;
      if (node.tagName === 'SELECT' && node.multiple) value = Array.from(node.selectedOptions, option => option.value);
      value = typeof value === 'string' ? value.slice(0, limit) : value;
      return { kind, value, truncated: typeof value === 'string' && value.length >= limit };
    }
    if (kind === 'attr') {
      const attribute = String(args.attribute || '');
      if (!/^[a-zA-Z_:][a-zA-Z0-9_.:-]{0,100}$/.test(attribute)) throw new Error('Invalid attribute name');
      if (protectedContent() && !['id', 'name', 'type', 'role', 'aria-label', 'placeholder'].includes(attribute))
        throw new Error('Sensitive input attributes require human control');
      let value = node.getAttribute(attribute);
      if (value !== null && ['href', 'src', 'action', 'formaction'].includes(attribute.toLowerCase())) {
        try {
          const url = new URL(value, location.href);
          url.username = '';
          url.password = '';
          value = url.href;
        } catch {}
      }
      return { kind, value: value === null ? null : String(value).slice(0, limit) };
    }
    throw new Error('Unknown inspection');
  }

  ensureVisible();
  if (action === 'point') {
    ensureEnabled();
    return hit(args.random === true, args.jitter);
  }
  if (action === 'safe') {
    ensureEnabled();
    safeNavigation();
    return { ok:true };
  }
  if (action === 'scrollintoview') {
    node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return { ok: true };
  }
  if (action === 'hover') {
    ensureEnabled();
    hit();
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      const EventType = type.startsWith('pointer') && win.PointerEvent ? win.PointerEvent : win.MouseEvent;
      node.dispatchEvent(new EventType(type, { bubbles: type !== 'pointerenter' && type !== 'mouseenter', composed: true }));
    }
    return { ok: true };
  }
  if (action === 'focus') {
    ensureEnabled();
    node.focus({ preventScroll: true });
    await Promise.resolve();
    if (document.activeElement !== node) throw new Error('Element could not receive focus');
    return { ok: true };
  }
  if (action === 'submit') {
    ensureEnabled();
    // A form that posts to another origin is a navigation the agent may not take on its own,
    // exactly like clicking a button that does it.
    safeNavigation();
    const form = node.form;
    if (!form || !form.isConnected) return { submitted: false, reason: 'the field is not inside a submittable form' };
    // Only a submit button of this form is a valid submitter: requestSubmit rejects anything
    // else, and a button that belongs to a nested form would submit the wrong one.
    const submitter = [...form.querySelectorAll('button,input')].find(candidate =>
      candidate.form === form && !candidate.disabled && candidate.isConnected &&
      (candidate.tagName === 'BUTTON'
        ? (candidate.getAttribute('type') || 'submit').toLowerCase() === 'submit'
        : String(candidate.type || '').toLowerCase() === 'submit')) || null;
    // The mark is what the caller reports, so it records the browser's decision rather than
    // the return value of a call: a submit event that fired and was not cancelled means the
    // form really submitted. A page that cancels it and logs in over fetch did not submit.
    // Every event is kept (bounded) so the decision is taken after the handlers ran: a
    // listener registered later than ours still marks the event cancelled, and a click that
    // follows a submittish requestSubmit needs its own event, not the first one.
    const mark = { form, events: [] };
    Object.defineProperty(win, '__tabFerreSubmit', { value: mark, configurable: true, writable: true });
    form.addEventListener('submit', event => {
      if (mark.events.length < 8) mark.events.push(event);
    });
    const point = submitter ? (() => {
      const rect = submitter.getBoundingClientRect();
      if (!rect.width || !rect.height) return undefined;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })() : undefined;
    let reason, method = 'none';
    if (typeof form.requestSubmit === 'function') {
      // Runs the same validation and submit pipeline as a person pressing the button; the
      // event is the browser's own, not a synthetic dispatch.
      try {
        if (submitter) { try { form.requestSubmit(submitter); } catch { form.requestSubmit(); } }
        else form.requestSubmit();
        method = 'requestSubmit';
      } catch (cause) { reason = String(cause?.message || cause).slice(0, 120); }
      // The submit event fires synchronously; the timeout lets a handler that settles over a
      // microtask mark the event as cancelled before the decision is taken.
      await new Promise(resolve => win.setTimeout(resolve, 0));
    } else reason = 'NO_REQUEST_SUBMIT';
    const event = mark.events.at(-1);
    const prevented = Boolean(event?.defaultPrevented);
    return { form: true, events: mark.events.length, prevented, method,
      submitted: mark.events.length > 0 && !prevented,
      ...(reason && { reason }), ...(point && { point }) };
  }
  if (action === 'submit_state') {
    const mark = win.__tabFerreSubmit;
    if (!mark || mark.form !== node.form)
      return { events: 0, submitted: false, reason: 'NO_SUBMISSION' };
    // A click can leave the submit event to the default action, which runs after the input
    // dispatch returns; one task turn is enough for it and for chained microtasks.
    await new Promise(resolve => win.setTimeout(resolve, 0));
    const event = mark.events.at(-1);
    return { events: mark.events.length, prevented: Boolean(event?.defaultPrevented),
      submitted: mark.events.length > 0 && !event?.defaultPrevented, method: 'click' };
  }
  if (action === 'click' || action === 'dblclick') {
    ensureEnabled();
    safeNavigation();
    hit();
    if (typeof node.click !== 'function') throw new Error('Element requires human control');
    const link = node.closest('a[href]');
    const targets = [];
    for (const [element, attribute] of [[link, 'target'], [node.form && node, 'formtarget']]) {
      if (!element) continue;
      targets.push([element, attribute, element.getAttribute(attribute)]);
      element.setAttribute(attribute, '_self');
    }
    try {
      if (action === 'click') node.click();
      else {
        for (let count = 1; count <= 2; count++) {
          node.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, composed: true, detail: count }));
          node.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, composed: true, detail: count }));
          node.dispatchEvent(new win.MouseEvent('click', { bubbles: true, composed: true, detail: count }));
        }
        node.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true, composed: true, detail: 2 }));
      }
    } finally {
      for (const [element, attribute, value] of targets) {
        // Preserve a target deliberately changed by a site's click handler.
        if (element.getAttribute(attribute) !== '_self') continue;
        if (value === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, value);
      }
    }
  } else if (action === 'fill' || action === 'type') {
    ensureEnabled();
    if (sensitive()) throw new Error('Sensitive input requires human control');
    if (!editable()) throw new Error('Ref is not an editable text field');
    if (action === 'fill') {
      const proto = node.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, args.text);
    } else if (typeof node.setRangeText === 'function' && node.selectionStart !== null) {
      node.setRangeText(args.text, node.selectionStart ?? node.value.length, node.selectionEnd ?? node.value.length, 'end');
    } else {
      const proto = node.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, node.value + args.text);
    }
    dispatchInput();
    await Promise.resolve();
    const expected = action === 'fill' ? args.text : undefined;
    if (!node.isConnected || (expected !== undefined && node.value !== expected))
      throw new Error('Fill value did not persist; take a fresh snapshot before retrying');
  } else if (action === 'select' || action === 'multi-select') {
    ensureEnabled();
    if (node.tagName !== 'SELECT') throw new Error('Ref is not a select');
    const values = Array.isArray(args.values) ? args.values : [args.value];
    if (action === 'multi-select' && !node.multiple) throw new Error('Select does not allow multiple values');
    if (values.some(value => !Array.from(node.options).some(option =>
      option.value === value && !option.disabled && !option.parentElement.matches('optgroup:disabled'))))
      throw new Error('Invalid option');
    for (const option of node.options)
      option.selected = values.includes(option.value) || (!node.multiple && option.value === values[0]);
    dispatchInput();
    await Promise.resolve();
    const selected = Array.from(node.selectedOptions, option => option.value);
    if (!node.isConnected || values.some(value => !selected.includes(value)))
      throw new Error('Selected value did not persist; take a fresh snapshot before retrying');
  } else if (action === 'check' || action === 'uncheck') {
    ensureEnabled();
    const want = action === 'check';
    if (node.matches('input[type=checkbox],input[type=radio]')) {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'checked').set.call(node, want);
    } else if (['checkbox', 'radio', 'switch'].includes(attr('role').toLowerCase()) || node.hasAttribute('aria-checked')) {
      node.setAttribute('aria-checked', String(want));
    } else throw new Error('Ref is not checkable');
    dispatchInput();
    await Promise.resolve();
    if (!node.isConnected || isChecked() !== want) throw new Error('Checked state did not persist');
  } else {
    throw new Error('Unknown element action');
  }
  return { ok: true };
}

async function dragBetween(target, origin) {
  const source = this;
  if (location.origin !== origin || source.ownerDocument !== document || target.ownerDocument !== document ||
      !source.isConnected || !target.isConnected || source.nodeType !== 1 || target.nodeType !== 1)
    throw new Error('Stale or disabled ref; take a fresh snapshot');
  if (source.matches('input[type=file]') || target.matches('input[type=file]'))
    throw new Error('File inputs require human control');
  const win = source.ownerDocument.defaultView;
  const check = node => {
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      const style = win.getComputedStyle(parent);
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true' ||
          parent.matches?.(':disabled,[aria-disabled="true"]') || style.display === 'none' || style.visibility !== 'visible')
        throw new Error('Stale or disabled ref; take a fresh snapshot');
    }
    if (!node.getClientRects().length) throw new Error('Element is not rendered; take a fresh snapshot');
  };
  check(source);
  check(target);
  const DataTransferType = win.DataTransfer;
  const dataTransfer = DataTransferType ? new DataTransferType() : null;
  const event = (type, cancelable = true) => {
    try {
      if (win.DragEvent) return new win.DragEvent(type, { bubbles: true, cancelable, composed: true, dataTransfer });
    } catch {}
    const result = new win.MouseEvent(type, { bubbles: true, cancelable, composed: true });
    if (dataTransfer) Object.defineProperty(result, 'dataTransfer', { value: dataTransfer });
    return result;
  };
  if (!source.dispatchEvent(event('dragstart'))) return { ok: false, cancelled: true };
  target.dispatchEvent(event('dragenter'));
  target.dispatchEvent(event('dragover'));
  const dropped = target.dispatchEvent(event('drop'));
  source.dispatchEvent(event('dragend', false));
  return { ok: dropped, ...(!dropped && { cancelled: true }) };
}

// Serialized into the page, so it must stay self-contained. It only observes: `policy.js`
// classifies the returned signals, and nothing here decides a tier or reads field values.
// Text is scanned only when the caller asks for it: a snapshot must keep working on pages
// that merely talk about verification, while a read can also recognise wording-only checks.
function challengeSignals(includeText) {
  // Serialized on its own, so the selector and the status read stay inside this function.
  const widgetSelector = 'iframe[src*="captcha" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
    '[class*="captcha" i],[class*="slider-verify" i],[class*="verify-slider" i]';
  const reasons = [];
  // reCAPTCHA v3 injects a permanent visible badge on normal pages and v2 loads its anchor
  // iframe inside the same badge container. Neither is a challenge the person must solve, so
  // a node inside a `grecaptcha*` container never counts as one. The v2 checkbox widget uses
  // `g-recaptcha` (no "grecaptcha") and stays detected.
  const passiveChallengeNode = node => {
    try { return Boolean(node.closest?.('[class*="grecaptcha" i],[id*="grecaptcha" i]')); }
    catch { return false; }
  };
  const visibleChallengeNode = node => {
    if (!node || !node.isConnected || passiveChallengeNode(node)) return false;
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true') return false;
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const visible = selector => {
    try { return Array.from(document.querySelectorAll(selector)).some(visibleChallengeNode); } catch { return false; }
  };
  if (/\/(?:captcha|challenge|antispider|_sec_check|punish|security[-_]?verify|verify[-_]?slider)(?:[/?#]|$)/i.test(location.href))
    reasons.push('url');
  if (/^(?:安全验证|人机验证|访问验证|Just a moment|Attention Required|Verify you are human)/i.test(String(document.title || '').trim()))
    reasons.push('title');
  if (visible(widgetSelector)) reasons.push('element');
  let text = '';
  if (includeText) {
    text = String((document.body && document.body.innerText) || '').slice(0, 4000);
    // Body text is not a challenge signal on its own: a help page can explain CAPTCHA or
    // verification codes. `policy.js` only lets this wording count when a visible interactive
    // widget is present, so no `text` reason is recorded here (it would bypass that gate and
    // turn an unrecognized page into a tier-2 handoff).
  }
  // Only visible widgets contribute tokens; a hidden captcha div must not classify a page.
  const elements = [];
  try {
    for (const node of Array.from(document.querySelectorAll(widgetSelector)).slice(0, 20))
      if (visibleChallengeNode(node)) elements.push([node.tagName, node.id, node.className].filter(Boolean).join(' ').toLowerCase());
  } catch {}
  let url = location.href;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    url = parsed.href;
  } catch {}
  const dom = {
    slider: visible('iframe[src*="slider" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
      '[class*="slider-verify" i],[class*="verify-slider" i]'),
    captcha: visible('iframe[src*="captcha" i],img[src*="captcha" i],[class*="captcha" i],[id*="captcha" i]'),
    otp: visible('input[autocomplete="one-time-code" i]')
  };
  let status = 0;
  try {
    const entry = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    status = Number(entry && entry.responseStatus) || 0;
  } catch {}
  return {
    reasons, url, title: String(document.title || '').slice(0, 1024), text, elements, dom, status
  };
}

function pageInfo(limit) {
  const maximum = Math.min(100000, Math.max(1, Number(limit) || 20000));
  const body = document.body || document.documentElement;
  // Chrome's innerText already skips non-rendered text; the tree walk is the fallback for DOM
  // adapters (jsdom) that do not implement it. Everything must stay inside this function: it is
  // serialized and evaluated in the page, not called from this module.
  let text;
  if (body && typeof body.innerText === 'string') {
    text = body.innerText;
  } else {
    const blocked = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const parts = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || blocked.has(parent.tagName)) continue;
      let hidden = false;
      for (let ancestor = parent; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (ancestor.hidden || style.display === 'none' || style.visibility === 'hidden') {
          hidden = true;
          break;
        }
      }
      if (hidden) continue;
      const value = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (value) parts.push(value);
    }
    text = parts.join(' ');
  }
  const joined = text.replace(/\s+/g, ' ').trim();
  let url = location.href;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    url = parsed.href;
  } catch {}
  const passiveChallengeNode = node => {
    try { return Boolean(node.closest?.('[class*="grecaptcha" i],[id*="grecaptcha" i]')); }
    catch { return false; }
  };
  const visible = node => {
    if (!node || !node.isConnected || passiveChallengeNode(node)) return false;
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true') return false;
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const anyVisible = selector => {
    try { return Array.from(document.querySelectorAll(selector)).some(visible); } catch { return false; }
  };
  const selector = 'iframe[src*="captcha" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
    '[class*="captcha" i],[class*="slider-verify" i],[class*="verify-slider" i]';
  // Same tokens as challengeSignals(): tag, id and classes, visible nodes only.
  const elements = [];
  try {
    for (const node of Array.from(document.querySelectorAll(selector)).slice(0, 20))
      if (visible(node)) elements.push([node.tagName, node.id, node.className].filter(Boolean).join(' ').toLowerCase());
  } catch {}
  const dom = {
    slider: anyVisible('iframe[src*="slider" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
      '[class*="slider-verify" i],[class*="verify-slider" i]'),
    captcha: anyVisible('iframe[src*="captcha" i],img[src*="captcha" i],[class*="captcha" i],[id*="captcha" i]'),
    otp: anyVisible('input[autocomplete="one-time-code" i]')
  };
  let status = 0;
  try {
    const entry = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    status = Number(entry && entry.responseStatus) || 0;
  } catch {}
  return {
    title: String(document.title || '').slice(0, 1024), url, text: joined.slice(0, maximum),
    truncated: joined.length > maximum, readyState: document.readyState,
    elements, dom, status
  };
}

function pageStatus() {
  let url = location.href;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    url = parsed.href;
  } catch {}
  const passiveChallengeNode = node => {
    try { return Boolean(node.closest?.('[class*="grecaptcha" i],[id*="grecaptcha" i]')); }
    catch { return false; }
  };
  const visible = node => {
    if (!node || !node.isConnected || passiveChallengeNode(node)) return false;
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true') return false;
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const anyVisible = selector => {
    try { return Array.from(document.querySelectorAll(selector)).some(visible); } catch { return false; }
  };
  const selector = 'iframe[src*="captcha" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
    '[class*="captcha" i],[class*="slider-verify" i],[class*="verify-slider" i]';
  // Same tokens as challengeSignals(): tag, id and classes, visible nodes only.
  const elements = [];
  try {
    for (const node of Array.from(document.querySelectorAll(selector)).slice(0, 20))
      if (visible(node)) elements.push([node.tagName, node.id, node.className].filter(Boolean).join(' ').toLowerCase());
  } catch {}
  const dom = {
    slider: anyVisible('iframe[src*="slider" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
      '[class*="slider-verify" i],[class*="verify-slider" i]'),
    captcha: anyVisible('iframe[src*="captcha" i],img[src*="captcha" i],[class*="captcha" i],[id*="captcha" i]'),
    otp: anyVisible('input[autocomplete="one-time-code" i]')
  };
  let status = 0;
  try {
    const entry = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    status = Number(entry && entry.responseStatus) || 0;
  } catch {}
  return {
    readyState: document.readyState, title: String(document.title || '').slice(0, 1024),
    url, elements, dom, status
  };
}

// Serialized into the page. Reports only shapes and booleans: no field values, no page text.
function loginProbe() {
  const rendered = node => {
    if (!node || !node.isConnected) return false;
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true') return false;
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)) return false;
    }
    return node.getClientRects().length > 0;
  };
  const usable = node => rendered(node) && !node.disabled && node.readOnly !== true &&
    !node.matches(':disabled,[aria-disabled="true"]');
  const passwords = Array.from(document.querySelectorAll('input[type=password]')).filter(usable).length;
  const forms = Array.from(document.querySelectorAll('form')).map(form => ({
    visible: rendered(form),
    hasPassword: Array.from(form.querySelectorAll('input[type=password]')).some(usable)
  }));
  let alert = false;
  try {
    alert = Array.from(document.querySelectorAll('[role=alert],[aria-live=assertive],.error,.alert'))
      .some(node => rendered(node) && String(node.textContent || '').replace(/\s+/g, ' ').trim() !== '');
  } catch {}
  const bodyText = () => {
    const body = document.body;
    if (!body) return '';
    if (typeof body.innerText === 'string') return body.innerText;
    const parts = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && parts.join(' ').length < 4000; node = walker.nextNode()) {
      if (!rendered(node.parentElement)) continue;
      const value = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (value) parts.push(value);
    }
    return parts.join(' ');
  };
  const text = bodyText().slice(0, 4000);
  const failureText = /(?:密码错误|账号或密码|用户名或密码|incorrect|invalid credentials|try again|登录失败|认证失败)/i.test(text);
  return { passwords, forms, alert, failureText };
}

// Serialized into the page. Classifies the challenge without ever returning its text.
function loginChallengeInfo() {
  const kinds = [];
  let tier = 0;
  const passiveChallengeNode = node => {
    try { return Boolean(node.closest?.('[class*="grecaptcha" i],[id*="grecaptcha" i]')); }
    catch { return false; }
  };
  const visibleChallengeNode = node => {
    if (!node || !node.isConnected || passiveChallengeNode(node)) return false;
    for (let parent = node; parent; parent = parent.parentElement || parent.getRootNode().host) {
      if (parent.hidden || parent.inert || parent.getAttribute?.('aria-hidden') === 'true') return false;
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const visibleChallenge = selector => {
    try { return Array.from(document.querySelectorAll(selector)).some(visibleChallengeNode); } catch { return false; }
  };
  const visibleText = () => {
    const body = document.body;
    if (!body) return '';
    if (typeof body.innerText === 'string') return body.innerText;
    const parts = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && parts.join(' ').length < 4000; node = walker.nextNode()) {
      if (!visibleChallengeNode(node.parentElement)) continue;
      const value = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (value) parts.push(value);
    }
    return parts.join(' ');
  };
  const text = visibleText().slice(0, 4000);
  if (visibleChallenge('iframe[src*="captcha" i],img[src*="captcha" i],[class*="captcha" i],[id*="captcha" i]')) {
    kinds.push('captcha');
    tier = 2;
  }
  if (visibleChallenge(
    '[class*="slider" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
    '[class*="slider-verify" i],[class*="verify-slider" i]'
  )) {
    kinds.push('slider');
    tier = 2;
  }
  if (/(?:验证码|短信验证|verification code|one-time code|one-time password)/i.test(text) &&
      visibleChallenge('input[autocomplete="one-time-code"],input[type="tel"]')) {
    kinds.push('otp');
    tier = 2;
  }
  if (/(?:操作过于频繁|请求过于频繁|too many requests|rate limit)/i.test(text)) {
    kinds.push('rate_limit');
    tier = Math.max(tier, 1);
  }
  if (/(?:账号已锁定|账户已锁定|account locked|account suspended)/i.test(text)) {
    kinds.push('account_locked');
    tier = 3;
  }
  // Body wording only counts together with an interactive check (visible widget or code
  // input); an article that explains "verify you are human" must not turn a login page into
  // a challenge. Title and URL stay active page context on their own.
  const interaction = visibleChallenge('iframe[src*="captcha" i],img[src*="captcha" i],' +
    '[class*="captcha" i],[id*="captcha" i]') ||
    visibleChallenge('[class*="slider" i],[id*="nc_1_wrapper" i],[class*="geetest" i],' +
      '[class*="slider-verify" i],[class*="verify-slider" i]') ||
    visibleChallenge('input[autocomplete="one-time-code" i],input[type="tel" i]');
  if (!tier && ((interaction &&
      /(?:请完成安全验证|请按住滑块|拖动滑块完成|人机验证|unusual traffic|Verify you are human|Press and hold)/i.test(text)) ||
      /^(?:安全验证|人机验证|访问验证|Just a moment|Attention Required|Verify you are human)/i.test(String(document.title || '').trim()) ||
      /\/(?:captcha|challenge|antispider|_sec_check|punish|security[-_]?verify|verify[-_]?slider)(?:[/?#]|$)/i.test(location.href))) {
    kinds.push('challenge');
    tier = 2;
  }
  return { tier, kinds: Array.from(new Set(kinds)) };
}

function pageUrl() {
  let url = location.href;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    url = parsed.href;
  } catch {}
  return url;
}

const loginSubmitText = /^(?:登录|登陆|登入|注册|sign\s*in|sign-in|log\s*in|login|continue|next|submit|提交|下一步)$/i;
const loginUserHint = /(?:user|email|account|login|phone|mobile|账号|邮箱|手机)/i;
const loginAutocompleteTokens = item =>
  String(item.autocomplete || '').toLowerCase().split(/\s+/).filter(Boolean);
const loginAutocompleteUser = item => {
  const tokens = loginAutocompleteTokens(item);
  return tokens.includes('username') || tokens.includes('email');
};

// Host-side grouping of read-only element profiles into ranked forms. Kept outside the
// serialized helpers so tests can exercise it directly.
export function loginFormsFromProfiles(profiles) {
  const groups = new Map();
  for (const profile of profiles) {
    const key = `${profile.frame}:${profile.formIndex}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(profile);
  }
  const forms = [];
  let ordinal = 0;
  for (const group of groups.values()) {
    const password = group
      .filter(item => item.visible && item.enabled && !item.readonly && item.type === 'password')
      .sort((left, right) => left.order - right.order)[0];
    if (!password) continue;
    const username = group
      .filter(item => {
        if (!item.visible || !item.enabled || item.readonly || item.tag !== 'input' ||
            !['', 'text', 'email', 'tel', 'search'].includes(item.type)) return false;
        const tokens = loginAutocompleteTokens(item);
        return !tokens.includes('one-time-code') && !tokens.includes('current-password') &&
          !tokens.includes('new-password');
      })
      .map(item => ({
        item,
        score: (loginAutocompleteUser(item) ? 10 : 0) +
          (item.type === 'email' ? 2 : 0) +
          (loginUserHint.test(`${item.name} ${item.placeholder}`) ? 2 : 0) +
          (item.type === 'tel' ? 0.5 : 0)
      }))
      .filter(candidate => candidate.score > 0)
      .sort((left, right) => right.score - left.score || left.item.order - right.item.order)[0]?.item || null;
    const submit = group
      .filter(item => item.visible && item.enabled && !item.readonly)
      .map(item => ({
        item,
        score: (loginSubmitText.test(String(item.text || '').trim()) ? 4 : 0) + (item.submitLike ? 3 : 0)
      }))
      .filter(candidate => candidate.score > 0)
      .sort((left, right) => right.score - left.score || left.item.order - right.item.order)[0]?.item || null;
    ordinal += 1;
    const confidence = Math.min(0.99, Math.round((
      0.5 + (username ? 0.2 : 0) + (submit ? 0.15 : 0) +
      (password.formIndex >= 0 ? 0.05 : 0) +
      (username && loginAutocompleteUser(username) ? 0.05 : 0)
    ) * 100) / 100);
    forms.push({
      formRef: `form-${ordinal}`,
      origin: password.origin,
      usernameRef: username?.ref || null,
      passwordRef: password.ref,
      submitRef: submit?.ref || null,
      method: password.method || 'post',
      confidence,
      iframe: Boolean(password.iframe),
      frame: password.frame,
      formIndex: password.formIndex,
      hasForm: password.formIndex >= 0
    });
  }
  forms.sort((left, right) => right.confidence - left.confidence ||
    String(left.formRef).localeCompare(String(right.formRef), 'en', { numeric: true }));
  return forms;
}

function selectorCount(selector) {
  return document.querySelectorAll(String(selector)).length;
}

function selectorInfo(selector, kind, attribute, styles, maxLength) {
  const node = document.querySelector(String(selector));
  if (!node) return { kind, value:null, missing:true };
  const limit = Math.min(50000, Math.max(1, Number(maxLength) || 20000));
  const textOf = () => String(node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const sensitive = () => {
    if (!node.matches('input,textarea')) return false;
    const type = String(node.getAttribute('type') || '').toLowerCase();
    const autocomplete = String(node.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    return type === 'password' || type === 'file' || autocomplete.some(value =>
      value === 'one-time-code' || value === 'current-password' || value === 'new-password' ||
      value.startsWith('cc-'));
  };
  if (kind === 'box') {
    const rect = node.getBoundingClientRect();
    return {
      kind, value:{
        x:rect.x, y:rect.y, left:rect.left, top:rect.top, right:rect.right, bottom:rect.bottom,
        width:rect.width, height:rect.height
      }
    };
  }
  if (kind === 'styles') {
    const allowed = [
      'display', 'visibility', 'opacity', 'position', 'color', 'background-color', 'font-family', 'font-size',
      'font-weight', 'line-height', 'text-align', 'overflow', 'cursor', 'pointer-events', 'z-index'
    ];
    const requested = Array.isArray(styles) ? styles.filter(item => allowed.includes(item)).slice(0, allowed.length) : allowed;
    const computed = getComputedStyle(node), value = {};
    for (const property of requested) value[property] = computed.getPropertyValue(property).slice(0, 512);
    return { kind, value };
  }
  if (sensitive() && ['text', 'html', 'value'].includes(kind))
    throw new Error('Sensitive input content requires human control');
  if (kind === 'text') {
    const value = textOf();
    return { kind, value, truncated:value.length >= limit };
  }
  if (kind === 'html') {
    const clone = node.cloneNode(true);
    for (const field of clone.matches?.('input,textarea') ? [clone] : Array.from(clone.querySelectorAll?.('input,textarea') || [])) {
      const type = String(field.getAttribute('type') || '').toLowerCase();
      const autocomplete = String(field.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
      if (type === 'file' || type === 'password' || autocomplete.some(value =>
        value === 'one-time-code' || value === 'current-password' || value === 'new-password' ||
        value.startsWith('cc-'))) {
        field.setAttribute('value', '[redacted]');
        if (field.tagName === 'TEXTAREA') field.textContent = '[redacted]';
      }
    }
    const value = String(clone.outerHTML || '').slice(0, limit);
    return { kind, value, truncated:String(clone.outerHTML || '').length > limit };
  }
  if (kind === 'value') {
    let value = node.value;
    if (node.tagName === 'SELECT' && node.multiple) value = Array.from(node.selectedOptions, option => option.value);
    value = typeof value === 'string' ? value.slice(0, limit) : value;
    return { kind, value, truncated:typeof value === 'string' && value.length >= limit };
  }
  if (kind === 'attr') {
    const name = String(attribute || '');
    if (!/^[a-zA-Z_:][a-zA-Z0-9_.:-]{0,100}$/.test(name)) throw new Error('Invalid attribute name');
    if (sensitive() && !['id', 'name', 'type', 'role', 'aria-label', 'placeholder'].includes(name))
      throw new Error('Sensitive input attributes require human control');
    let value = node.getAttribute(name);
    if (value !== null && ['href', 'src', 'action', 'formaction'].includes(name.toLowerCase())) {
      try {
        const url = new URL(value, location.href);
        url.username = '';
        url.password = '';
        value = url.href;
      } catch {}
    }
    return { kind, value:value === null ? null : String(value).slice(0, limit) };
  }
  throw new Error('Unknown inspection');
}

// Serialized into the page, so it must stay self-contained. Caller selectors only reach the
// DOM through querySelector/querySelectorAll; this fixed function is the only code that runs.
// URLs are resolved but not sanitized here: the extension-side sanitizer redacts token query
// parameters and truncates, so one implementation governs every public href/src.
function pageExtract(request) {
  const collapse = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const boundedNumber = (value, fallback, minimum, maximum) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, Math.floor(parsed))) : fallback;
  };
  const selectable = selector => {
    try { document.querySelectorAll(String(selector)); return true; } catch { return false; }
  };
  const sensitive = node => {
    if (!node || node.nodeType !== 1 || !node.matches('input,textarea')) return false;
    const type = node.matches('input') ? String(node.getAttribute('type') || '').toLowerCase() : '';
    const autocomplete = String(node.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    if (type === 'password' || type === 'file' || autocomplete.some(value =>
      value === 'one-time-code' || value === 'current-password' || value === 'new-password' ||
      value.startsWith('cc-'))) return true;
    // One-time codes and payment fields are often plain inputs with no autocomplete. Name,
    // id, placeholder and labels carry the intent; match those hints for any editable node.
    const hints = ['name', 'id', 'autocomplete', 'placeholder', 'aria-label', 'data-testid']
      .map(attribute => String(node.getAttribute(attribute) || '')).join(' ').toLowerCase();
    return /(?:^|[^a-z])(?:otp|one[-_ ]?time|cvv|cvc|card[-_ ]?number|security[-_ ]?code|verification[-_ ]?code|auth[-_ ]?code)(?:[^a-z]|$)/.test(hints) ||
      /验证码|短信验证|支付密码|卡号|安全码/.test(hints);
  };
  const absoluteUrl = raw => {
    try {
      const url = new URL(String(raw), location.href);
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      url.username = '';
      url.password = '';
      return url.href.slice(0, 4096);
    } catch {
      return null;
    }
  };
  // A field marked raw keeps the URL as written for internal callers (workflow detail opens);
  // only fields the caller explicitly asks for are raw, and the public result stays redacted.
  const raw = new Set(Array.isArray(request.raw) ? request.raw.map(String) : []);
  const root = String(request.root || '');
  if (!selectable(root)) return { invalidSelector: root };
  const fields = {};
  for (const [name, field] of Object.entries(request.fields || {}).slice(0, 10)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/.test(name) ||
        ['index', 'missing', 'valid', 'rawHrefs', '__proto__', 'constructor', 'prototype'].includes(name)) continue;
    if (!field || typeof field !== 'object' || Array.isArray(field) || !selectable(field.selector))
      return { invalidSelector: String(field?.selector ?? '') };
    fields[name] = field;
  }
  const names = Object.keys(fields);
  const limit = boundedNumber(request.limit, 100, 0, 100);
  const startIndex = boundedNumber(request.startIndex, 0, 0, 1_000_000);
  const required = Array.isArray(request.required) ? request.required.filter(name => names.includes(name)) : [];
  const roots = Array.from(document.querySelectorAll(root));
  const rows = [];
  for (const [offset, element] of roots.slice(0, limit).entries()) {
    const row = { index: startIndex + offset }, missing = [];
    for (const name of names) {
      const field = fields[name];
      const maxChars = boundedNumber(field.maxChars, 1000, 1, 10000);
      let value = null, node = null;
      try { node = element.matches(field.selector) ? element : element.querySelector(field.selector); } catch {}
      if (node && !sensitive(node)) {
        if (field.kind === 'attr') {
          const attribute = String(field.attribute || '').toLowerCase();
          if (['href', 'src', 'alt', 'title', 'aria-label'].includes(attribute)) {
            const attributeValue = node.getAttribute(attribute);
            if (attributeValue !== null && attributeValue !== '') {
              value = attribute === 'href' || attribute === 'src'
                ? absoluteUrl(attributeValue) : collapse(attributeValue).slice(0, maxChars) || null;
            }
          }
        } else {
          const text = collapse(node.innerText ?? node.textContent);
          value = text ? text.slice(0, maxChars) : null;
        }
      }
      row[name] = value;
      if (value === null) missing.push(name);
    }
    if (raw.size) {
      // Internal-only sibling values; NativePage strips them before the public result leaves
      // the extension, so they never reach MCP, CLI, digest, artifacts or logs.
      const internal = {};
      for (const name of raw) {
        if (!names.includes(name) || fields[name].kind !== 'attr' ||
            !['href', 'src'].includes(String(fields[name].attribute).toLowerCase()) ||
            typeof row[name] !== 'string') continue;
        internal[name] = row[name];
      }
      if (Object.keys(internal).length) row.rawHrefs = internal;
    }
    row.missing = missing;
    row.valid = required.every(name => row[name] !== null);
    rows.push(row);
  }
  return { rows, matched: roots.length };
}

// A selector snapshot publishes the selected subtree, so it needs the subtree's node ids.
// The AX tree arrives as one array ordered like the page; a Map from node id to node turns
// collection into a single O(n) pass, where looking each visited node up with a fresh scan
// was O(n²) and dominated deep subtrees. `childIds` is the edge flatten() walks, so it is
// the tree shape here too; `parentId` is optional in CDP replies and is not published.
// Nodes keep tree order and the scoped root is prepended; flatten() restates depth from it.
// The root carries the frame being scoped (the selected node's frame by default).
export function scopeTree(nodes, startId, frameId) {
  const index = new Map();
  for (const node of nodes) if (!index.has(node.nodeId)) index.set(node.nodeId, node);
  const start = index.get(startId);
  if (!start) return undefined;
  const included = new Set([start.nodeId]);
  const stack = [start];
  while (stack.length) {
    const node = stack.pop();
    for (const childId of node.childIds || []) {
      if (included.has(childId)) continue;
      included.add(childId);
      const child = index.get(childId);
      if (child) stack.push(child);
    }
  }
  const scopedRoot = {
    nodeId:`selector-${start.nodeId}`, role:{ value:'RootWebArea' }, name:start.name,
    frameId:frameId ?? start.frameId, childIds:[start.nodeId], ignored:false
  };
  return [scopedRoot, ...nodes.filter(node => included.has(node.nodeId))];
}

export class NativePage {
  static MAX_OBJECTS = 1024;
  #send;
  #verify;
  #origin;
  #prefix;
  #sequence;
  #refs;
  #document;
  #frames;
  #framesDirty = true;
  #framesVersion = 0;
  #objects = new Map();
  // Every handle resolved into #objectGroup stays live until the group is released, so the
  // cache map alone cannot size the group: a raced miss or a replaced handle is no longer
  // addressable from the map yet still holds renderer memory. This set is the real count.
  #handles = new Set();
  #globals = new Map();
  #objectGroup;
  #topFrame;
  #selectedFrame;
  #topContext;
  #topUrl;
  #humanize;
  #rhythm;
  #pointer;
  #viewport;
  #inputs;
  #stuck = null;
  constructor(send, verify, origin, { inputMs = 2_500, input, rhythm = null } = {}) {
    this.#send = send;
    this.#verify = verify;
    this.#origin = origin;
    this.#rhythm = rhythm || createRhythm();
    // The keyboard gets its own derived stream so pointer moves never shift key gaps.
    const inputRhythm = rhythm ? createRhythm({ seed: `${rhythm.seed}:keyboard` }) : createRhythm();
    this.#inputs = input || new NativeInput(send, { timeoutMs:inputMs, rhythm:inputRhythm, natural:isHighRisk(origin) });
    this.#prefix = crypto.randomUUID();
    this.#objectGroup = `tab-ferre-${this.#prefix}`;
    this.#sequence = 0;
    this.#refs = new Map();
    this.#frames = new Map();
    // High-risk sites get the slower pointer and per-key fill defaults.
    this.#humanize = isHighRisk(origin);
    this.#pointer = null;
  }
  // A native input dispatch can wait on a renderer that never acknowledges it. Bound each
  // event so a stalled pointer or key degrades to the synthetic action instead of wedging.
  #input(method, args, timeoutMs) {
    return this.#inputs.dispatch(method, args, timeoutMs);
  }
  async #discoverFrames(identity) {
    // A frame event that arrives while discovery is in flight makes this tree stale as soon as
    // it returns; the version keeps the dirty flag set for the next snapshot in that case.
    const version = this.#framesVersion;
    const { frameTree } = await this.#send('Page.getFrameTree');
    if (!frameTree?.frame?.id) throw new Error('Document loading; frame tree unavailable');
    const flattened = [];
    const visit = (entry, parent) => {
      if (!entry?.frame?.id) return;
      flattened.push({ frame: entry.frame, parent });
      for (const child of entry.childFrames || []) visit(child, entry.frame.id);
    };
    visit(frameTree, undefined);
    const previous = this.#frames;
    const frames = new Map();
    await this.#send('Accessibility.enable');
    for (const item of flattened) {
      const frame = item.frame;
      const inherited = item.parent ? frames.get(item.parent)?.origin : this.#origin;
      const url = safeUrl(frame.url || inherited || '');
      let ownerBackend;
      if (item.parent) {
        try {
          const owner = await this.#send('DOM.getFrameOwner', { frameId: frame.id });
          ownerBackend = owner?.backendNodeId;
        } catch {}
      }
      const old = previous.get(frame.id);
      const sameLoader = !frame.loaderId || old?.loaderId === frame.loaderId;
      let context = old?.url === url && sameLoader ? old.context : undefined;
      let error;
      if (!context) {
        try {
          const result = await this.#send('Page.createIsolatedWorld', {
            frameId: frame.id,
            worldName: `tab-ferre-actions-${frame.id}`
          });
          context = result.executionContextId;
        } catch (cause) {
          error = String(cause?.message || cause || 'Frame is unavailable');
        }
      }
      frames.set(frame.id, {
        id: frame.id, parent: item.parent, url, origin: frameOrigin(frame, inherited),
        ownerBackend, context, error, loaderId: frame.loaderId
      });
    }
    const top = frames.get(frameTree.frame.id);
    if (!top?.context) throw new Error(top?.error || 'Document loading; isolated world unavailable');
    await this.#verify(identity);
    this.#frames = frames;
    this.#topFrame = top.id;
    if (!this.#selectedFrame || !frames.has(this.#selectedFrame)) this.#selectedFrame = top.id;
    this.#topContext = top.context;
    this.#topUrl = top.url;
    this.#framesDirty = version !== this.#framesVersion;
    // Contexts of dropped frames are gone; keep the handles of the frames that survived.
    await this.#releaseGlobals(new Set([...frames.values()].map(frame => frame.context)));
  }
  // Frame discovery is authoritative until a frame event, a document change or a failed frame
  // AX read says otherwise; there is no TTL, because a TTL would refresh trees that events
  // already proved current and still miss events that arrive inside its window.
  invalidateFrames() {
    this.#framesDirty = true;
    this.#framesVersion++;
  }
  syncDocumentUrl(frameId, url) {
    if (frameId && frameId === this.#topFrame) this.#topUrl = safeUrl(url);
  }
  async #releaseObjects() {
    if (!this.#handles.size) return;
    try { await this.#send('Runtime.releaseObjectGroup', { objectGroup: this.#objectGroup }); }
    catch {}
    finally { this.#objects.clear(); this.#handles.clear(); }
  }
  async #prepare(identity) {
    const changed = this.#document !== identity.document;
    if (changed) {
      this.#refs.clear();
      await this.#releaseObjects();
      await this.#releaseGlobals();
      this.#document = undefined;
      this.#selectedFrame = undefined;
    } else if (!this.#framesDirty) {
      await this.#verify(identity);
      return;
    }
    await this.#discoverFrames(identity);
    this.#document = identity.document;
  }
  async #resolveElement(entry) {
    const { object } = await this.#send('DOM.resolveNode', {
      backendNodeId: entry.backend, executionContextId: entry.context,
      objectGroup: this.#objectGroup
    });
    if (!object?.objectId) throw stale();
    this.#handles.add(object.objectId);
    return object.objectId;
  }
  // Snapshot entries carry a ref; internal entries (a child frame's owner iframe) do not, but
  // their backend node id is just as stable while the document is, so key on both and let the
  // per-entry context/document check invalidate either kind.
  #objectKey(entry) {
    return entry.ref ? `ref:${entry.ref}` : `node:${entry.context}:${entry.backend}`;
  }
  #rememberElement(key, objectId, entry) {
    this.#objects.set(key, { objectId, context: entry.context, document: this.#document });
  }
  async #callElement(entry, action, args = {}) {
    if (!entry.context) throw new Error('Frame is unavailable for fixed actions');
    const key = this.#objectKey(entry);
    const cached = this.#objects.get(key);
    // A hit needs no new handle, so it must not pay the cap's group release (and lose it).
    const hit = cached && cached.context === entry.context && cached.document === this.#document;
    // One group release clears every handle at once, so a long-lived tab never accumulates
    // remote objects past the cap and never pays a per-ref release round trip.
    if (!hit && this.#handles.size >= NativePage.MAX_OBJECTS) await this.#releaseObjects();
    let objectId = hit ? cached.objectId : await this.#resolveElement(entry);
    if (!hit) this.#rememberElement(key, objectId, entry);
    const call = () => this.#send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: elementAction.toString(),
      arguments: [action, args, entry.origin].map(value => ({ value })), returnByValue: true, awaitPromise: true
    });
    let result;
    try {
      result = await call();
    } catch (error) {
      // A framework re-render can discard the remote object while the element still matches
      // the ref. Re-resolve once; a second loss is a real failure and surfaces unchanged.
      if (!/Could not find object/.test(String(error?.message || error))) throw error;
      this.#objects.delete(key);
      objectId = await this.#resolveElement(entry);
      this.#rememberElement(key, objectId, entry);
      result = await call();
    }
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Element action failed';
      throw new Error(description.split('\n')[0].replace(/^(?:\w*Error):\s*/, ''));
    }
    return result.result.value;
  }
  async #callDrag(source, target) {
    if (!source.context || source.context !== target.context || source.frame !== target.frame || source.origin !== target.origin)
      throw new Error('Drag requires source and target in the same frame');
    const sourceObject = await this.#send('DOM.resolveNode', {
      backendNodeId: source.backend, executionContextId: source.context
    });
    const targetObject = await this.#send('DOM.resolveNode', {
      backendNodeId: target.backend, executionContextId: target.context
    });
    if (!sourceObject.object?.objectId || !targetObject.object?.objectId) throw stale();
    try {
      const result = await this.#send('Runtime.callFunctionOn', {
        objectId: sourceObject.object.objectId, functionDeclaration: dragBetween.toString(),
        arguments: [{ objectId: targetObject.object.objectId }, { value: source.origin }],
        returnByValue: true, awaitPromise: true
      });
      if (result.exceptionDetails) {
        const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Drag failed';
        throw new Error(description.split('\n')[0].replace(/^(?:\w*Error):\s*/, ''));
      }
      return result.result.value;
    } finally {
      await Promise.all([
        this.#send('Runtime.releaseObject', { objectId: sourceObject.object.objectId }).catch(() => {}),
        this.#send('Runtime.releaseObject', { objectId: targetObject.object.objectId }).catch(() => {})
      ]);
    }
  }
  async #framePoint(entry, random = false) {
    const jitter = random ? { x: this.#rhythm.uniform(-1, 1), y: this.#rhythm.uniform(-1, 1) } : undefined;
    const point = await this.#callElement(entry, 'point', { random, jitter });
    let frame = this.#frames.get(entry.frame);
    while (frame?.parent) {
      const parent = this.#frames.get(frame.parent);
      if (!parent?.context || !frame.ownerBackend)
        throw new Error('Frame is unavailable for native pointer input');
      const owner = await this.#callElement({
        backend: frame.ownerBackend, context: parent.context, origin: parent.origin, frame: parent.id
      }, 'point');
      point.x += owner.x;
      point.y += owner.y;
      frame = parent;
    }
    return point;
  }
  async #typeText(entry, value, { replace = false, expected, natural = false } = {}) {
    try {
      await this.#callElement(entry, 'guard');
      await this.#callElement(entry, 'focus');
    } catch { return false; }
    if (replace) await this.#callElement(entry, 'fill', { text:'' });
    let typed = 0;
    try {
      typed = await this.#inputs.type(String(value), { natural });
      if (expected !== undefined) {
        const current = await this.#callElement(entry, 'inspect', { kind:'value' });
        if (String(current?.value ?? '') !== String(expected)) return typed === 0 ? false : 'partial';
      }
      return true;
    } catch (error) { return typed > 0 || error.typed > 0 ? 'partial' : false; }
  }
  async #toggleByClick(entry, normalized, args = {}) {
    const want = normalized === 'check';
    let before;
    try {
      before = await this.#callElement(entry, 'state');
      await this.#callElement(entry, 'safe');
    } catch { return null; }
    if (before?.checked === want) return { ok:true, checked:want };
    if (typeof before?.checked !== 'boolean') return null;
    if (!(await this.#dispatchPointer(entry, 'click', undefined, args))) return null;
    const after = await this.#callElement(entry, 'state').catch(() => null);
    return after?.checked === want ? { ok:true, checked:want } : null;
  }
  async #dispatchPointer(entry, action, target, args = {}) {
    const button = args.button || 'left';
    const modifierBits = { Alt:1, Control:2, Meta:4, Shift:8 };
    const modifiers = String(args.modifiers || '').split(/[,+]/).filter(Boolean)
      .reduce((value, item) => value | (modifierBits[item] || 0), 0);
    const send = (type, x, y, extra = {}) => this.#input('Input.dispatchMouseEvent', {
      type, x, y, button: 'none', clickCount: 0, modifiers, ...extra
    });
    // Explicit arguments win; otherwise only high-risk sites pay for the slower path.
    const human = args.humanize === true || (args.humanize !== false && this.#humanize);
    try {
      const point = await this.#framePoint(entry, human);
      const targetSize = Math.min(Number(point.width) || 0, Number(point.height) || 0);
      let end = point;
      if (action === 'hover') {
        if (human) await this.#humanMove(send, point, { targetSize });
        else await send('mouseMoved', point.x, point.y);
      } else if (action === 'click' || action === 'dblclick') {
        if (human) await this.#humanMove(send, point, { targetSize });
        else await send('mouseMoved', point.x, point.y);
        const clicks = action === 'dblclick' ? 2 : 1;
        const buttons = { left:1, right:2, middle:4 }[button];
        for (let count = 1; count <= clicks; count++) {
          // A person presses right after aiming; the aiming time already sits in
          // the move. The dwell between press and release is the part that has
          // to stay inside the human 60-120ms band.
          if (human) await sleep(this.#rhythm.uniform(20, 70));
          await send('mousePressed', point.x, point.y, { button, buttons, clickCount:count });
          if (human) await sleep(this.#rhythm.uniform(55, 150));
          await send('mouseReleased', point.x, point.y, { button, buttons:0, clickCount:count });
          if (human && count < clicks) await sleep(this.#rhythm.uniform(80, 180));
        }
      } else if (action === 'drag') {
        const destination = await this.#framePoint(target, human);
        const destinationSize = Math.min(Number(destination.width) || 0, Number(destination.height) || 0);
        end = destination;
        if (human) await this.#humanMove(send, point, { targetSize });
        else await send('mouseMoved', point.x, point.y);
        await send('mousePressed', point.x, point.y, { button:'left', buttons:1, clickCount:1 });
        if (human) {
          // A held drag occasionally pauses mid-way while the person re-aims.
          await sleep(this.#rhythm.uniform(30, 90));
          if (this.#rhythm.uniform(0, 1) < 0.3) await sleep(this.#rhythm.uniform(40, 120));
          await this.#humanMove(send, destination, { button:'left', buttons:1, drag:true, targetSize:destinationSize });
        } else {
          for (let step = 1; step <= 4; step++) {
            await send('mouseMoved',
              point.x + (destination.x - point.x) * step / 4,
              point.y + (destination.y - point.y) * step / 4,
              { button:'left', buttons:1 });
          }
        }
        await send('mouseReleased', destination.x, destination.y, { button:'left', buttons:0, clickCount:1 });
      } else return false;
      this.#pointer = { x: end.x, y: end.y };
      return { ok:true, native:true, ...(human && { humanized:true }) };
    } catch {
      return false;
    }
  }
  // A minimum-jerk approach: the pointer accelerates and decelerates like an arm move,
  // arrives on a curved path, sometimes overshoots and corrects, and settles with a
  // sub-pixel drift before the press. Durations come from the seeded rhythm, so a pinned
  // seed reproduces the whole trajectory.
  async #humanMove(send, point, { button = 'none', buttons = 0, drag = false, targetSize = 0 } = {}) {
    const rhythm = this.#rhythm;
    const start = await this.#pointerStart(point);
    let dx = point.x - start.x, dy = point.y - start.y;
    const distance = Math.hypot(dx, dy);
    const normalX = distance ? -dy / distance : 0, normalY = distance ? dx / distance : 0;
    const viewport = await this.#viewportSize();
    const edge = Math.min(point.x, point.y, viewport.width - point.x, viewport.height - point.y);
    let duration = rhythm.duration(distance, { targetSize, drag });
    // Overshooting a small target or one near the viewport edge would miss; drags must
    // land exactly on the drop point.
    const overshoot = edge < 40 ? 0 : rhythm.overshoot(distance, targetSize, { drag });
    if (overshoot) duration *= 1.15;
    // The main path ends past the target when overshooting; a couple of correction
    // events then pull the pointer back before the press.
    const endX = overshoot ? point.x + (dx / (distance || 1)) * overshoot : point.x;
    const endY = overshoot ? point.y + (dy / (distance || 1)) * overshoot : point.y;
    const pathX = endX - start.x, pathY = endY - start.y;
    const chord = Math.hypot(pathX, pathY);
    const pathNormalX = chord ? -pathY / chord : 0, pathNormalY = chord ? pathX / chord : 0;
    // A bounded lateral bow: the curve deviates a predictable fraction of the chord
    // (about 1–4% after the cubic's midpoint factor) instead of sometimes running straight.
    const bend = rhythm.bend(distance);
    const first = { x: start.x + pathX * 0.32 + pathNormalX * bend, y: start.y + pathY * 0.32 + pathNormalY * bend };
    const second = { x: start.x + pathX * 0.68 + pathNormalX * bend * 0.45, y: start.y + pathY * 0.68 + pathNormalY * bend * 0.45 };
    const steps = Math.min(48, Math.max(8, Math.round(duration / 16)));
    const stepMs = duration / steps;
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      // Minimum-jerk position profile: s(τ)=10τ³−15τ⁴+6τ⁵. Its velocity peaks at τ=0.5.
      const eased = t * t * t * (10 + t * (-15 + 6 * t)), inverse = 1 - eased;
      const x = inverse ** 3 * start.x + 3 * inverse ** 2 * eased * first.x +
        3 * inverse * eased ** 2 * second.x + eased ** 3 * endX;
      const y = inverse ** 3 * start.y + 3 * inverse ** 2 * eased * first.y +
        3 * inverse * eased ** 2 * second.y + eased ** 3 * endY;
      await send('mouseMoved', x + rhythm.uniform(-0.35, 0.35), y + rhythm.uniform(-0.35, 0.35),
        buttons ? { button, buttons } : {});
      if (step < steps) await sleep(stepMs);
    }
    if (overshoot) {
      const corrections = rhythm.uniform(0, 1) < 0.5 ? 1 : 2;
      for (let index = 1; index <= corrections; index++) {
        await sleep(rhythm.uniform(8, 25));
        await send('mouseMoved', endX + (point.x - endX) * index / corrections,
          endY + (point.y - endY) * index / corrections, buttons ? { button, buttons } : {});
      }
    }
    // Landing settle: one or two sub-pixel events, then the press happens at the point.
    const settle = rhythm.uniform(0, 1) < 0.5 ? 1 : 2;
    for (let index = 0; index < settle; index++) {
      await sleep(rhythm.uniform(8, 25));
      await send('mouseMoved', point.x + rhythm.uniform(-0.5, 0.5), point.y + rhythm.uniform(-0.5, 0.5),
        buttons ? { button, buttons } : {});
    }
    this.#pointer = { x: point.x, y: point.y };
  }
  async #pointerStart(point) {
    const viewport = await this.#viewportSize();
    const last = this.#pointer;
    if (last && last.x >= 0 && last.y >= 0 && last.x <= viewport.width && last.y <= viewport.height) return last;
    // No known pointer yet: arrive from a plausible direction at a human-ish distance.
    const angle = this.#rhythm.uniform(0, Math.PI * 2), distance = this.#rhythm.uniform(120, 400);
    return {
      x: Math.min(viewport.width - 2, Math.max(2, point.x + Math.cos(angle) * distance)),
      y: Math.min(viewport.height - 2, Math.max(2, point.y + Math.sin(angle) * distance))
    };
  }
  async #viewportSize() {
    if (this.#viewport && Date.now() - this.#viewport.at < 5000) return this.#viewport;
    const metrics = await this.#send('Page.getLayoutMetrics').catch(() => null);
    const viewport = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
    this.#viewport = {
      width: Number(viewport.clientWidth) || 1280,
      height: Number(viewport.clientHeight) || 800,
      at: Date.now()
    };
    return this.#viewport;
  }
  // `globalThis` is one handle per execution context, so resolving and releasing it around
  // every call cost two extra round trips on the observation path (snapshot, read, extract,
  // status). The handle lives as long as its context, so it is cached per context and dropped
  // when the document changes or frame discovery replaces the context.
  async #globalObject(context) {
    const cached = this.#globals.get(context);
    if (cached) return cached;
    let global;
    try {
      global = await this.#send('Runtime.evaluate', {
        expression: 'globalThis', ...(context !== undefined && { contextId: context })
      });
    } catch (error) {
      throw this.#lostContext(error) ?? error;
    }
    const objectId = global.result?.objectId;
    if (!objectId) throw new Error('Page context is unavailable');
    this.#globals.set(context, objectId);
    return objectId;
  }
  // A context that dies between `#verify` and the call (navigation, closed frame), and a cached
  // handle whose context died, both mean the snapshot the caller holds is gone. Reporting that
  // as a document change lets the caller retake a snapshot instead of failing on a raw CDP error.
  #lostContext(error) {
    return /Cannot find context|Execution context was destroyed|Cannot find object|Could not find object/i
      .test(String(error?.message ?? error)) ? new Error('Document changed; take a fresh snapshot') : undefined;
  }
  async #releaseGlobals(keep) {
    for (const [context, objectId] of this.#globals) {
      if (keep?.has(context)) continue;
      this.#globals.delete(context);
      await this.#send('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }
  async #callGlobal(fn, args = [], context = this.#topContext) {
    for (let attempt = 1; ; attempt++) {
      const objectId = await this.#globalObject(context);
      let result;
      try {
        result = await this.#send('Runtime.callFunctionOn', {
          objectId, functionDeclaration: fn.toString(),
          arguments: args.map(value => ({ value })), returnByValue: true, awaitPromise: true
        });
      } catch (error) {
        // A cached handle dies with its context. Resolve a fresh one once, then report.
        if (attempt === 1 && this.#globals.get(context) === objectId) {
          this.#globals.delete(context);
          continue;
        }
        throw this.#lostContext(error) ?? error;
      }
      if (result.exceptionDetails) {
        const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Page inspection failed';
        throw new Error(description.split('\n')[0].replace(/^(?:\w*Error):\s*/, ''));
      }
      return result.result.value;
    }
  }
  async #entry(identity, ref, { allowDisabled = false, allowIgnored = false } = {}) {
    const entry = this.#refs.get(ref);
    if (!entry || this.#document !== identity.document) throw stale();
    const { nodes } = await this.#send('Accessibility.getPartialAXTree', {
      backendNodeId: entry.backend, fetchRelatives: false
    });
    const current = nodes.find(node => node.backendDOMNodeId === entry.backend);
    if (!current || (!allowIgnored && current.ignored) || role(current) !== entry.role ||
        fullName(current) !== entry.signature || (!allowDisabled && properties(current).disabled === true))
      throw stale();
    return entry;
  }
  async #probe(identity, ref) {
    if (this.#document !== identity.document) return { attached: false, stale: true };
    const entry = this.#refs.get(ref);
    if (!entry) return { attached: false, stale: true };
    const { nodes } = await this.#send('Accessibility.getPartialAXTree', {
      backendNodeId: entry.backend, fetchRelatives: false
    });
    const current = nodes.find(node => node.backendDOMNodeId === entry.backend);
    if (!current || role(current) !== entry.role || fullName(current) !== entry.signature)
      return { attached: false, stale: true };
    try {
      return { ...(await this.#callElement(entry, 'state')), attached: true };
    } catch {
      return { attached: false };
    }
  }
  // The page helpers only collect signals; the tier table lives in policy.js so the host and
  // the extension never disagree. Nothing from the page text reaches the error: details carry
  // the tier, the matched kinds and where/when it was seen, so a caller can branch without
  // receiving page content.
  #challengeVerdict(signals, { unrecognized = false } = {}) {
    if (!signals) return null;
    const base = {
      ...signals,
      unrecognized: unrecognized || (Array.isArray(signals.reasons) && signals.reasons.length > 0)
    };
    const verdict = classifyChallenge(base);
    if (!(verdict.tier > 0)) {
      this.#stuck = null;
      return null;
    }
    const repeats = this.#challengeRepeats(signals);
    const final = repeats >= 3 && verdict.tier < 2 ? classifyChallenge({ ...base, repeats }) : verdict;
    return final.tier > 0 ? final : null;
  }
  // A page that keeps showing the same unnamed obstacle at the same URL is not a page the
  // agent can get past by retrying: after three identical challenge observations the tier-1
  // rate limit escalates to a tier-2 handoff. Clean pages never count, so repeated snapshots
  // of a working page cannot trip this.
  #challengeRepeats(signals) {
    const signature = [signals.url, signals.title, (signals.elements || []).join('|')].join('\0');
    const previous = this.#stuck;
    if (previous && previous.signature === signature) previous.count += 1;
    else this.#stuck = { signature, count: 1 };
    return this.#stuck.count;
  }
  async #pageChallengeVerdict(includeText) {
    const signals = await this.#callGlobal(challengeSignals, [includeText]);
    return this.#challengeVerdict(signals);
  }
  #challengeOrigin() {
    try { return new URL(this.#topUrl || this.#origin).origin; } catch { return this.#origin; }
  }
  #guardChallenge(verdict) {
    if (!verdict || !(verdict.tier > 0)) return;
    const kinds = verdict.kinds.length ? verdict.kinds : ['challenge'];
    const error = new TabError(codes.CHALLENGE,
      `Challenge page detected (${kinds.join(', ')}); stopping the agent for human takeover`);
    error.details = {
      tier: verdict.tier, kinds, origin: this.#challengeOrigin(),
      detectedAt: new Date().toISOString()
    };
    throw error;
  }
  async snapshot(identity, publish = true, options) {
    const normalized = normalizeSnapshotArgs(publish, options);
    await this.#prepare(identity);
    // A snapshot stays cheap and does not scan body text: only URL, title and visible widgets
    // classify here. `read` adds wording-only checks.
    this.#guardChallenge(await this.#pageChallengeVerdict(false));
    const { publish: shouldPublish, options: snapshotOptions } = normalized;
    const maxDepth = snapshotOptions.depth === undefined ? Infinity :
      bounded(snapshotOptions.depth, Infinity, 0, 64);
    const interactive = snapshotOptions.interactive === true;
    const compact = snapshotOptions.compact === true;
    const includeAll = snapshotOptions.includeAll === true;
    const trees = new Map(), errors = new Map();
    const topOnly = snapshotOptions.frames === 'top';
    const frameTimeout = bounded(snapshotOptions.frameTimeout, 4_000, 250, 10_000);
    const frameBudget = bounded(snapshotOptions.frameBudget, 12_000, 1_000, 15_000);
    const frameDeadline = Date.now() + frameBudget;
    if (topOnly) {
      this.#selectedFrame = this.#topFrame;
      for (const frame of this.#frames.values())
        if (frame.id !== this.#topFrame) errors.set(frame.id, 'Skipped by frames=top');
    }
    const frames = topOnly
      ? [this.#frames.get(this.#topFrame)].filter(Boolean)
      : [...this.#frames.values()];
    for (const frame of frames) {
      const remaining = frameDeadline - Date.now();
      if (remaining < 250) {
        errors.set(frame.id, 'Snapshot frame budget exhausted');
        continue;
      }
      try {
        const { nodes } = await withTimeout(
          this.#send('Accessibility.getFullAXTree', { frameId: frame.id }),
          frame.id === this.#topFrame ? remaining : Math.min(frameTimeout, remaining),
          'Frame accessibility tree timed out'
        );
        trees.set(frame.id, nodes);
      } catch (error) {
        const message = String(error?.message || error || 'Frame is unavailable');
        errors.set(frame.id, message);
        // A frame that failed once may load on the next attempt; rediscovery retries its AX
        // read, and a persistent failure stays frameUnavailable without blocking other frames.
        this.#framesDirty = true;
        if (frame.id === this.#topFrame && message === 'Frame accessibility tree timed out')
          throw new TabError(codes.COMMAND_TIMEOUT,
            'Snapshot timed out while reading the top frame; retry with compact, a scoped selector, or frames=top');
      }
      if (!frame.context) errors.set(frame.id, frame.error || 'Frame actions are unavailable');
    }
    const topTree = trees.get(this.#topFrame);
    if (!topTree) throw new Error(errors.get(this.#topFrame) || 'Document loading; request a fresh snapshot');
    const topRoot = topTree.find(node => node.frameId === this.#topFrame && role(node) === 'RootWebArea') ||
      topTree.find(node => role(node) === 'RootWebArea');
    if (!topRoot) throw new Error(errors.get(this.#topFrame) || 'Document loading; request a fresh snapshot');
    if (snapshotOptions.selector) {
      this.#selectedFrame = this.#topFrame;
      const { root } = await this.#send('DOM.getDocument', { depth:-1 });
      const { nodeId } = await this.#send('DOM.querySelector', {
        nodeId:root?.nodeId, selector:String(snapshotOptions.selector)
      });
      if (!nodeId) throw new Error('No element matches selector');
      const { node: selectedNode } = await this.#send('DOM.describeNode', { nodeId });
      const start = topTree.find(item => item.backendDOMNodeId === selectedNode?.backendNodeId);
      if (!start) throw new Error('Selected element is not exposed in the accessibility tree');
      const scoped = scopeTree(topTree, start.nodeId, this.#topFrame);
      if (!scoped) throw new Error('Selected element is not exposed in the accessibility tree');
      trees.set(this.#topFrame, scoped);
    }

    const prior = new Map([...this.#refs.values()].map(entry => [`${entry.frame}:${entry.backend}`, entry]));
    const refs = new Map(), nodes = [], frameBases = new Map([[this.#topFrame, 0]]), flattened = new Map();
    let truncated = false, optionsLeft = 96, visitedTotal = 0;

    const flatten = async frame => {
      if (flattened.has(frame.id)) return flattened.get(frame.id);
      const tree = trees.get(frame.id);
      if (!tree) {
        const result = { items: [], root: undefined };
        flattened.set(frame.id, result);
        return result;
      }
      const byId = new Map(tree.map(node => [node.nodeId, node]));
      const root = tree.find(node => node.frameId === frame.id && role(node) === 'RootWebArea') ||
        tree.find(node => role(node) === 'RootWebArea');
      if (!root) {
        const result = { items: [], root: undefined };
        flattened.set(frame.id, result);
        return result;
      }
      const result = [], visited = new Set();
      const stack = [{ node: root, depth: frameBases.get(frame.id) || 0, parentName: '', parentRole: '' }];
      while (stack.length) {
        if (nodes.length + result.length >= 600 || visitedTotal + visited.size >= 12000) {
          truncated = true;
          break;
        }
        const { node, depth, parentName, parentRole } = stack.pop();
        if (!node || visited.has(node.nodeId)) continue;
        visited.add(node.nodeId);
        if (node.frameId && node.frameId !== frame.id) continue;
        const kind = role(node), label = name(node), state = properties(node);
        const isFrame = frameRoles.has(kind);
        const includedRole = Boolean(kind) && !node.ignored &&
          !['RootWebArea', 'InlineTextBox', 'LineBreak', 'none'].includes(kind) &&
          (kind !== 'generic' || (includeAll && node.backendDOMNodeId)) &&
          !(kind === 'text' && (!label || label === parentName)) &&
          (!interactive || interactiveRoles.has(kind) || isFrame) &&
          !(compact && kind === 'text') &&
          depth <= maxDepth;
        if (includedRole) {
          const item = {
            depth, role: kind, name: label, disabled: state.disabled === true, frame: frame.id,
            ...(!frame.context && { frameUnavailable:true })
          };
          for (const key of ['checked', 'expanded', 'selected', 'pressed', 'required', 'readonly', 'level']) {
            if (state[key] !== undefined) item[key] = state[key] === 'true' ? true : state[key] === 'false' ? false : state[key];
          }
          if (isFrame) {
            const child = [...this.#frames.values()].find(candidate =>
              candidate.parent === frame.id && candidate.ownerBackend === node.backendDOMNodeId);
            if (child) {
              item.childFrame = child.id;
              if (errors.has(child.id)) item.frameUnavailable = true;
            }
          }
          if (kind !== 'text' && node.backendDOMNodeId && frame.context) {
            const key = `${frame.id}:${node.backendDOMNodeId}`;
            const old = prior.get(key);
            const signature = fullName(node);
            const ref = old?.role === kind && old.signature === signature && old.context === frame.context ? old.ref :
              `${identity.document}:${this.#prefix}:${++this.#sequence}`;
            item.ref = ref;
            const entry = {
              ref, backend: node.backendDOMNodeId, role: kind, signature, frame: frame.id,
              context: frame.context, origin: frame.origin
            };
            refs.set(ref, entry);
            if (['combobox', 'listbox'].includes(kind) && optionsLeft > 0 && frame.context) {
              try {
                const choices = await this.#callElement(entry, 'options');
                if (choices.options) {
                  item.options = choices.options.slice(0, optionsLeft);
                  optionsLeft -= item.options.length;
                  if (choices.moreOptions || item.options.length < choices.options.length) item.moreOptions = true;
                }
              } catch {}
            }
          }
          result.push(item);
        }
        for (const id of [...(node.childIds || [])].reverse()) {
          const child = byId.get(id);
          if (child) stack.push({
            node: child, depth: depth + (includedRole ? 1 : 0),
            parentName: includedRole ? label : parentName, parentRole: includedRole ? kind : parentRole
          });
          else truncated = true;
        }
      }
      visitedTotal += visited.size;
      const value = { items: result, root };
      flattened.set(frame.id, value);
      return value;
    };

    const appendFrame = async frame => {
      const { items } = await flatten(frame);
      nodes.push(...items);
      for (const child of this.#frames.values()) {
        if (child.parent !== frame.id) continue;
        const ownerItem = items.find(item => item.childFrame === child.id);
        if (snapshotOptions.selector && !ownerItem) continue;
        const base = ownerItem ? ownerItem.depth + 1 : (frameBases.get(frame.parent) || 0) + 1;
        frameBases.set(child.id, base);
        await appendFrame(child);
      }
    };
    const selected = this.#selectedFrame === this.#topFrame ? this.#frames.get(this.#topFrame) : this.#frames.get(this.#selectedFrame);
    if (!selected) throw new Error('Selected frame is unavailable');
    await appendFrame(selected);
    const include = new Set((Array.isArray(snapshotOptions.include) ? snapshotOptions.include : [])
      .filter(value => value === 'href' || value === 'src'));
    const linksTruncated = include.size ? await this.#snapshotLinks(nodes, refs, include) : false;
    await this.#verify(identity);
    if (shouldPublish) this.#refs = refs;
    return {
      document: identity.document,
      title: name(topRoot),
      url: safeUrl(this.#topUrl),
      frame: this.#selectedFrame,
      selectedFrame: this.#selectedFrame,
      nodes,
      truncated,
      ...(linksTruncated && { linksTruncated: true })
    };
  }
  // href/src come from attributes already in the DOM: no navigation, request or page script.
  // DOM.getAttributes is not usable here: the protocol gives it a mandatory frontend
  // `nodeId` and no `backendNodeId`, so calling it with the backend id we hold fails with
  // -32602 on a real browser. DOM.describeNode does accept `backendNodeId` and returns the
  // element's `attributes` as the same flat [name, value, ...] list, one call per ref.
  // `depth: 0` keeps the reply to the node itself. A node that left the document makes it
  // throw; it just gets no href/src.
  async #described(entry) {
    try {
      const { node } = await this.#send('DOM.describeNode', { backendNodeId: entry.backend, depth: 0 });
      if (!node || !Array.isArray(node.attributes)) return null;
      const attributes = new Map();
      for (let index = 0; index + 1 < node.attributes.length; index += 2)
        attributes.set(String(node.attributes[index]).toLowerCase(), String(node.attributes[index + 1]));
      return { nodeName: String(node.nodeName || '').toUpperCase(), attributes };
    } catch {
      return null;
    }
  }
  // The old in-page `inspect` refused href/src on password, one-time-code, cc-* and file
  // inputs (`protectedContent`). describeNode hands back the same attributes, so the same
  // rule still holds without a second round trip.
  #protectedInput({ nodeName, attributes }) {
    if (nodeName !== 'INPUT' && nodeName !== 'TEXTAREA') return false;
    const type = nodeName === 'INPUT' ? String(attributes.get('type') || '').toLowerCase() : '';
    if (type === 'file') return true;
    const autocomplete = String(attributes.get('autocomplete') || '').toLowerCase().split(/\s+/);
    return type === 'password' || autocomplete.some(value =>
      value === 'one-time-code' || value === 'current-password' || value === 'new-password' ||
      value.startsWith('cc-'));
  }
  // Same value the in-page `inspect` returned for href/src: resolved against the document
  // URL of the node's frame (so `#frag` and `?q` keep their path), credentials stripped and
  // capped at the inspection limit. Unparsable stays as the raw string. The frame-tree URL is
  // the closest thing to the page's `location.href` available without another round trip; a
  // same-document pushState between the frame tree and this read can therefore differ.
  #absoluteUrl(value, base) {
    try {
      const url = new URL(value, base);
      url.username = '';
      url.password = '';
      return url.href.slice(0, 20000);
    } catch {
      return String(value).slice(0, 20000);
    }
  }
  async #linkValue({ entry, attribute }) {
    const described = await this.#described(entry);
    if (!described || this.#protectedInput(described)) return null;
    const raw = described.attributes.get(attribute);
    if (raw === undefined) return null;
    return sanitizeUrl(this.#absoluteUrl(raw, this.#frames.get(entry.frame)?.url || entry.origin));
  }
  async #snapshotLinks(nodes, refs, include) {
    const targets = [];
    for (const item of nodes) {
      const attribute = item.role === 'link' && include.has('href') ? 'href'
        : item.role === 'image' && include.has('src') ? 'src' : undefined;
      if (!attribute || !item.ref) continue;
      const entry = refs.get(item.ref);
      if (entry) targets.push({ item, entry, attribute });
    }
    let budget = snapshotLinkBudget, linksTruncated = false;
    for (let index = 0; index < targets.length && !linksTruncated; index += 8) {
      const batch = targets.slice(index, index + 8);
      const values = await Promise.all(batch.map(target => this.#linkValue(target)));
      for (const [slot, value] of values.entries()) {
        if (!value) continue;
        if (value.length > budget) { linksTruncated = true; break; }
        budget -= value.length;
        batch[slot].item[batch[slot].attribute] = value;
      }
    }
    return linksTruncated;
  }
  async pageInfo(identity, options = {}) {
    await this.#prepare(identity);
    const maximum = bounded(options.maxChars, 20000, 1, 100000);
    const frame = this.#frames.get(this.#selectedFrame);
    const value = await this.#callGlobal(pageInfo, [maximum], frame?.context);
    await this.#verify(identity);
    this.#guardChallenge(this.#challengeVerdict(value));
    const { elements, dom, status, ...info } = value;
    return info;
  }
  async read(identity, options = {}) {
    return this.pageInfo(identity, options);
  }
  // Structured extraction runs the same fixed function in each requested frame's isolated
  // world; callers only supply CSS selectors and a bounded field table.
  async extract(identity, request = {}) {
    await this.#prepare(identity);
    this.#guardChallenge(await this.#pageChallengeVerdict(false));
    const frames = request.frames === 'all'
      ? [...this.#frames.values()]
      : [this.#frames.get(this.#topFrame)];
    const started = Date.now(), rows = [];
    // The whole call is bounded to 100 rows, not each frame: a caller asking for 10 rows from
    // every frame used to receive 10 per frame. A frame beyond the cap is still queried with
    // limit 0 so truncation is reported only when it actually has matches.
    const wanted = Math.min(Number(request.limit) || 100, 100);
    let truncated = false;
    for (const frame of frames) {
      if (!frame?.context) continue;
      const limit = Math.max(0, wanted - rows.length);
      const result = await this.#callGlobal(pageExtract, [{
        ...request,
        limit,
        startIndex: rows.length
      }], frame.context);
      if (result && result.invalidSelector !== undefined)
        throw new TabError(codes.INVALID_SELECTOR,
          `Invalid selector: ${String(result.invalidSelector).slice(0, 2048)}`);
      const extracted = Array.isArray(result?.rows) ? result.rows : [];
      if ((Number(result?.matched) || 0) > extracted.length) truncated = true;
      rows.push(...extracted);
    }
    await this.#verify(identity);
    return this.#publicExtract(rows, truncated, started, request.fields);
  }
  // Every public href/src field leaves the extension redacted. When the host asked for raw
  // fields, the unredacted values ride along under rawHrefs; the host strips them before the
  // result reaches any client, digest, artifact or log, so a workflow can open a detail page
  // without the token ever being serialized as a public value.
  #publicExtract(rows, truncated, started, fields = {}) {
    const urlFields = Object.entries(fields)
      .filter(([, field]) => field && field.kind === 'attr' &&
        ['href', 'src'].includes(String(field.attribute).toLowerCase()))
      .map(([name]) => name);
    for (const row of rows) {
      for (const name of urlFields) {
        if (typeof row[name] === 'string') row[name] = sanitizeUrl(row[name]);
      }
      const internal = row.rawHrefs;
      if (!internal || typeof internal !== 'object') continue;
      // A raw value that the public sanitizer would drop (javascript:, data:, credentials-only)
      // is not offered internally either, so internal callers cannot bypass the protocol rule.
      for (const [name, value] of Object.entries(internal)) {
        if (typeof value !== 'string' || !/^https?:/i.test(value) || sanitizeUrl(value) === null)
          internal[name] = null;
      }
    }
    return { ok: true, count: rows.length, truncated, rows, elapsedMs: Date.now() - started };
  }
  async status(identity) {
    await this.#prepare(identity);
    const frame = this.#frames.get(this.#selectedFrame);
    const value = await this.#callGlobal(pageStatus, [], frame?.context);
    await this.#verify(identity);
    this.#guardChallenge(this.#challengeVerdict(value));
    const { elements, dom, status, ...info } = value;
    return info;
  }
  async inspect(identity, request, kind, options = {}) {
    if (typeof request === 'string' && typeof kind === 'string') request = { ref: request, kind, ...options };
    else if (typeof request === 'string') request = { ref: request };
    if (!request || typeof request !== 'object') throw new Error('Inspection requires arguments');
    await this.#prepare(identity);
    if (request.kind === 'title' || request.kind === 'url') {
      const info = await this.status(identity);
      return { kind:request.kind, value:request.kind === 'title' ? info.title : info.url };
    }
    if (request.kind === 'count' && request.selector) {
      const frame = this.#frames.get(this.#selectedFrame);
      if (!frame?.context) throw new Error('Selected frame is unavailable');
      const value = await this.#callGlobal(selectorCount, [request.selector], frame.context);
      await this.#verify(identity);
      return { kind:'count', selector:request.selector, value };
    }
    if (request.selector) {
      const frame = this.#frames.get(this.#selectedFrame);
      if (!frame?.context) throw new Error('Selected frame is unavailable');
      const result = await this.#callGlobal(
        selectorInfo,
        [request.selector, request.kind, request.attribute || null,
          request.styles || null, request.maxLength ?? null],
        frame.context
      );
      await this.#verify(identity);
      return { selector:request.selector, ...result };
    }
    if (!request.ref) throw new Error('Inspection requires a ref');
    const entry = await this.#entry(identity, request.ref, { allowDisabled: true, allowIgnored: true });
    const result = await this.#callElement(entry, 'inspect', {
      kind: request.kind || 'text',
      attribute: request.attribute,
      styles: request.styles,
      maxLength: request.maxLength
    });
    await this.#verify(identity);
    return { ref: request.ref, ...result };
  }
  async get(identity, request, kind, options = {}) {
    return this.inspect(identity, request, kind, options);
  }
  // Only the browser can populate a real FileList, so files are set through CDP instead of a
  // synthetic event. The host has already validated every path; this method proves the target
  // is a file input and then lets the page's own input/change handlers run.
  async upload(identity, request = {}) {
    const files = Array.isArray(request.files) ? request.files : [];
    if (!files.length) throw new TabError(codes.INVALID_REQUEST, 'upload requires files');
    if (files.some(value => typeof value !== 'string' || !value))
      throw new TabError(codes.INVALID_REQUEST, 'upload requires absolute file paths');
    await this.#prepare(identity);
    let backend;
    if (request.ref) {
      const entry = await this.#entry(identity, request.ref, { allowDisabled:true, allowIgnored:true });
      backend = entry.backend;
    } else if (request.selector) {
      // Selectors resolve in the top document, the same scope a snapshot selector uses; a
      // frame's input is addressed by its ref.
      this.#selectedFrame = this.#topFrame;
      const { root } = await this.#send('DOM.getDocument', { depth:-1 });
      const found = await this.#send('DOM.querySelector', { nodeId:root?.nodeId, selector:String(request.selector) });
      if (!found?.nodeId) throw new TabError(codes.INVALID_SELECTOR, 'No element matches selector');
      const { node } = await this.#send('DOM.describeNode', { nodeId:found.nodeId });
      backend = node?.backendNodeId;
    } else {
      throw new TabError(codes.INVALID_REQUEST, 'upload requires ref or selector');
    }
    if (!Number.isInteger(backend)) throw new TabError(codes.STALE_REF, 'Element is no longer attached');
    const { node } = await this.#send('DOM.describeNode', { backendNodeId:backend });
    const attributes = Array.isArray(node?.attributes) ? node.attributes : [];
    const attribute = name => {
      for (let index = 0; index < attributes.length; index += 2)
        if (attributes[index] === name) return attributes[index + 1];
      return undefined;
    };
    if (String(node?.nodeName || '').toLowerCase() !== 'input' ||
        String(attribute('type') ?? 'text').toLowerCase() !== 'file')
      throw new TabError(codes.NOT_FILE_INPUT, 'Target is not an <input type=file>');
    if (files.length > 1 && attribute('multiple') === undefined)
      throw new TabError(codes.MULTIPLE_NOT_ALLOWED, 'The file input does not accept multiple files');
    await this.#send('DOM.setFileInputFiles', { files:[...files], backendNodeId:backend });
    await this.#verify(identity);
    return { files:files.length };
  }
  async is(identity, request = {}) {
    await this.#prepare(identity);
    const probe = await this.#probe(identity, request.ref);
    const value = {
      attached: probe.attached,
      present: probe.attached,
      visible: probe.attached && probe.visible === true,
      hidden: !probe.attached || probe.visible !== true,
      enabled: probe.attached && probe.enabled === true,
      disabled: !probe.attached || probe.enabled !== true,
      checked: probe.attached && probe.checked === true,
      unchecked: !probe.attached || probe.checked !== true,
      detached: !probe.attached,
      absent: !probe.attached
    }[request.state];
    if (value === undefined) throw new Error('Unknown element state');
    return { ref:request.ref, state:request.state, value };
  }
  async frame(identity, request = {}) {
    await this.#prepare(identity);
    if (request.main || !request.ref) {
      this.#selectedFrame = this.#topFrame;
      return { main:true, frame:{ id:this.#topFrame, url:safeUrl(this.#topUrl) } };
    }
    const entry = await this.#entry(identity, request.ref, { allowDisabled:true, allowIgnored:true });
    if (!frameRoles.has(entry.role)) throw new Error('Ref is not an iframe');
    const child = [...this.#frames.values()].find(frame =>
      frame.parent === entry.frame && frame.ownerBackend === entry.backend);
    if (!child) throw new Error('Iframe content is unavailable');
    if (!child.context) throw new Error(child.error || 'Iframe actions are unavailable');
    this.#selectedFrame = child.id;
    return { main:false, frame:{ id:child.id, url:child.url, origin:child.origin } };
  }
  async find(identity, locator = {}, options = {}) {
    if (!locator || typeof locator !== 'object' || Array.isArray(locator)) throw new Error('Locator object required');
    await this.#prepare(identity);
    const fields = ['text', 'label', 'placeholder', 'alt', 'title', 'testid'];
    if (!this.#refs.size || fields.some(key => typeof locator[key] === 'string'))
      await this.snapshot(identity, { includeAll: true });
    const matches = [], limit = bounded(options.limit, 600, 1, 600), exact = locator.exact === true;
    for (const entry of this.#refs.values()) {
      if (matches.length >= limit) break;
      // Filter on the cached role/name first: validating every ref against the browser costs
      // one Accessibility.getPartialAXTree round trip each, even for refs that cannot match.
      if (locator.role && String(locator.role).toLocaleLowerCase() !== entry.role.toLocaleLowerCase()) continue;
      if (locator.name && !compareText(entry.signature, locator.name, exact)) continue;
      await this.#entry(identity, entry.ref, { allowDisabled: true, allowIgnored: true });
      const requested = Object.fromEntries(fields.filter(key => typeof locator[key] === 'string').map(key => [key, locator[key]]));
      if (Object.keys(requested).length) {
        const result = await this.#callElement(entry, 'match', { locator: { ...requested, exact } });
        if (!Object.values(result.matches).every(Boolean)) continue;
      }
      matches.push({ ref: entry.ref, role: entry.role, name: trim(entry.signature), frame: entry.frame });
    }
    // A miss is also how agents check absence. Validate the cached refs so a changed page cannot
    // look like an empty one; only the no-match path pays this cost.
    if (!matches.length) {
      for (const entry of this.#refs.values())
        await this.#entry(identity, entry.ref, { allowDisabled: true, allowIgnored: true });
    }
    await this.#verify(identity);
    return { matches, count: matches.length, ...(matches.length >= limit && { truncated: true }) };
  }
  async locator(identity, locator = {}, options = {}) {
    return this.find(identity, locator, options);
  }
  async count(identity, locator = {}, options = {}) {
    return (await this.find(identity, locator, options)).count;
  }
  // After dispatch, a navigation may replace the document before this check runs. When the
  // caller asked to settle, it will observe the new document and report it, so a document-gone
  // failure here must not turn a dispatched action into an error. Pre-dispatch checks stay strict.
  async #afterAction(identity, settle) {
    try { await this.#verify(identity); }
    catch (error) {
      if (!settle) throw error;
      const message = String(error?.message ?? '');
      if ([codes.DOCUMENT_CHANGED, codes.DOCUMENT_LOADING].includes(error?.code) ||
          /^(?:Document (?:changed|loading)\b|No (?:response from page|receiver)|Page left the approved origin|Could not establish connection|Receiving end does not exist|Extension context invalidated)/.test(message))
        return;
      throw error;
    }
  }
  // One read-only snapshot, then one profile read per interactive control. The snapshot
  // supplies refs and their frame contexts; profiles supply the attributes that classify a
  // login form. Nothing is typed, focused or clicked, and no field value is read.
  async login(identity) {
    await this.#prepare(identity);
    const challenge = await this.#callGlobal(loginChallengeInfo, []);
    if (challenge.tier > 0) {
      const info = await this.#callGlobal(pageStatus, []).catch(() => ({ title: '', url: this.#topUrl }));
      return {
        document: identity.document, title: info.title || '', url: info.url || this.#topUrl,
        frame: this.#topFrame, nodes: [], truncated: false, forms: [], challenge
      };
    }
    let snap;
    try {
      snap = await this.snapshot(identity, true, { interactive: true });
    } catch (error) {
      if (codeFor(error) !== codes.CHALLENGE) throw error;
      const info = await this.#callGlobal(pageStatus, []).catch(() => ({ title: '', url: this.#topUrl }));
      return {
        document: identity.document, title: info.title || '', url: info.url || this.#topUrl,
        frame: this.#topFrame, nodes: [], truncated: false, forms: [],
        challenge: { tier: 2, kinds: ['challenge'] }
      };
    }
    const profiles = [];
    let order = 0;
    for (const node of snap.nodes) {
      const submitLink = node.role === 'link' && loginSubmitText.test(String(node.name || '').trim());
      if (!['textbox', 'searchbox', 'button'].includes(node.role) && !submitLink) continue;
      const entry = this.#refs.get(node.ref);
      if (!entry?.context) continue;
      let profile;
      try {
        profile = await this.#callElement(entry, 'login_profile');
      } catch {
        continue;
      }
      if (!profile) continue;
      profiles.push({
        ...profile,
        ref: node.ref,
        frame: entry.frame,
        origin: entry.origin,
        iframe: entry.frame !== this.#topFrame,
        order: order++
      });
    }
    const forms = loginFormsFromProfiles(profiles);
    if (!forms.length)
      throw new TabError(codes.LOGIN_FORM_NOT_FOUND, 'No visible login form was found on this page');
    if (forms.length > 1 && forms[0].confidence - forms[1].confidence < 0.1)
      throw new TabError(codes.LOGIN_FORM_AMBIGUOUS,
        'Multiple login forms match; refusing to guess which one to fill');
    return { ...snap, forms, challenge: { tier: 0, kinds: [] } };
  }
  // One poll. The host owns the deadline and cadence; this read only reports what the page
  // looks like now, including whether the URL changed since the login snapshot.
  async loginState(identity, args = {}) {
    await this.#prepare(identity);
    const baseline = args.baseline && typeof args.baseline === 'object' ? args.baseline : null;
    const challenge = await this.#callGlobal(loginChallengeInfo, []);
    const topUrl = await this.#callGlobal(pageUrl, []);
    const frame = baseline ? this.#frames.get(baseline.frame) : this.#frames.get(this.#topFrame);
    const frameAvailable = !baseline || !baseline.frame || this.#frames.has(baseline.frame);
    const probe = frameAvailable && frame?.context
      ? await this.#callGlobal(loginProbe, [], frame.context)
      : await this.#callGlobal(loginProbe, [], this.#topContext);
    const resolved = baseline || {
      url: topUrl,
      frame: frame?.id ?? this.#topFrame,
      formIndex: probe.forms.findIndex(form => form.hasPassword),
      hasForm: probe.forms.some(form => form.hasPassword),
      hadPassword: probe.passwords > 0
    };
    const current = resolved.formIndex >= 0 ? probe.forms[resolved.formIndex] : null;
    const formPresent = Boolean(current?.visible);
    return {
      ...(baseline ? {} : { baseline: resolved }),
      url: topUrl,
      urlChanged: topUrl !== resolved.url,
      passwordPresent: probe.passwords > 0,
      formPresent,
      formGone: resolved.hasForm === true && !formPresent,
      errorSignal: Boolean(probe.alert || probe.failureText),
      challenge
    };
  }
  async secretFill(identity, args = {}) {
    await this.#prepare(identity);
    const entry = await this.#entry(identity, args.ref);
    // Cross-origin iframes cannot be driven with native input, and posting a secret into one
    // would hand it to an untrusted frame. Leave that page to the human instead.
    if (entry.frame !== this.#topFrame)
      throw new TabError(codes.AUTH_FRAME_UNSUPPORTED, 'Password fields inside frames require handoff');
    if (entry.origin !== this.#origin)
      throw new TabError(codes.ORIGIN_MISMATCH, 'Element is outside the approved origin');
    const value = typeof args.value === 'string' ? args.value : '';
    args.value = '';
    if (!value) throw new TabError(codes.INVALID_REQUEST, 'A secret value is required');
    await this.#verify(identity);
    const guard = async () => {
      try { return await this.#callElement(entry, 'secret_guard'); }
      catch (error) { throw new TabError(codeFor(error), error.message); }
    };
    await guard();
    try { await this.#callElement(entry, 'secret_clear'); }
    catch (error) { throw new TabError(codeFor(error), error.message); }
    const start = async () => {
      await this.#callElement(entry, 'secret_clear');
      await this.#callElement(entry, 'focus');
    };
    await start();
    let typed = 0;
    let cause;
    try { typed = await this.#inputs.type(value, { natural: true }); }
    catch (error) { cause = error; }
    // Dispatched characters are not proof the field kept them: a readOnly, page-managed or
    // autofilled input can drop some of them. Read the length back (never the value) so the
    // caller does not get filled:true for a field that holds something else.
    let kept = typed ? Number((await guard())?.length) : -1;
    if (!typed || kept !== value.length) {
      // Trusted per-key events stall or land nowhere inside a login form: autofill and the
      // password manager sit between the dispatch and the editor, and a form with a username
      // field is what turns those paths on. One editing command commits the same value, so
      // retry once from a clean field and let the read-back make the decision.
      await start();
      try { await this.#inputs.dispatch('Input.insertText', { text: value }); }
      catch (error) {
        throw new TabError(codeFor(cause ?? error),
          `Typing the secret failed: ${String((cause ?? error)?.message ?? (cause ?? error))}`, cause ?? error);
      }
      // A detached debugger or a dead renderer fails above with its own code, never a
      // generic "did not accept"; a field that still drops the value is reported as such.
      if (Number((await guard())?.length) !== value.length)
        throw new TabError(codes.ACTION_FAILED, typed > 0
          ? 'The password field did not retain the secret'
          : 'The password field did not accept the secret');
    }
    let submission;
    if (args.submit === true) submission = await this.#submit(entry);
    const submitted = submission?.submitted === true;
    // The fill still succeeds; the challenge verdict is informational and never throws here.
    const signals = await this.#callGlobal(challengeSignals, [false]).catch(() => null);
    const verdict = signals && classifyChallenge({
      ...signals,
      unrecognized: (signals.reasons || []).length > 0
    });
    return {
      filled: true, submitted,
      ...(submission && { submit: submitted
        ? { ok: true, ...(submission.method && { method: submission.method }) }
        : { ok: false, code: submission.code || codes.SUBMIT_UNCONFIRMED,
            ...(submission.reason && { reason: submission.reason }) } }),
      ...(verdict?.tier > 0 && { challenge: { tier: verdict.tier, kinds: verdict.kinds } })
    };
  }
  // `submitted:true` has to mean the page submitted. The DOM path runs the browser's own
  // submit pipeline; when that reports no submission the submit button is pressed with real
  // pointer input; when neither can prove it, the fill stays a fill and the caller is told
  // the submission was not confirmed.
  async #submit(entry) {
    let result;
    try { result = await this.#callElement(entry, 'submit'); }
    catch (cause) {
      const message = String(cause?.message ?? cause ?? '');
      // A navigation started by the submission destroys this execution context. That loss is
      // the submission itself, not a failure to submit, so it still counts as confirmed.
      if ([codes.DOCUMENT_CHANGED, codes.DOCUMENT_LOADING].includes(codeFor(cause)) ||
          /context (?:was )?(?:destroyed|not found)|Cannot find context|navigated or closed|Inspected target/i.test(message))
        return { submitted: true, method: 'requestSubmit', navigated: true };
      // Leaving the origin needs the person. Report it as a submit code, not as a failed fill:
      // the secret is already in the field and the caller has to see both facts.
      return { submitted: false, code: codeFor(cause), reason: message.slice(0, 160) };
    }
    if (result?.submitted === true) return { submitted: true, method: result.method || 'requestSubmit' };
    if (result?.point && Number.isFinite(result.point.x) && Number.isFinite(result.point.y)) {
      const before = Number(result.events) || 0;
      try {
        await this.#pointerClick(result.point);
        const state = await this.#callElement(entry, 'submit_state');
        const fired = (Number(state?.events) || 0) > before;
        if (fired && state?.submitted === true) return { submitted: true, method: 'click' };
        return { submitted: false, code: codes.SUBMIT_UNCONFIRMED,
          reason: fired ? 'the page cancelled the submit event'
            : 'no submit event after pressing the submit button' };
      } catch (cause) {
        const message = String(cause?.message ?? cause ?? '');
        // The button did submit and the page navigated away; the lost context is the result.
        if ([codes.DOCUMENT_CHANGED, codes.DOCUMENT_LOADING].includes(codeFor(cause)) ||
            /context (?:was )?(?:destroyed|not found)|Cannot find context|navigated or closed|Inspected target/i.test(message))
          return { submitted: true, method: 'click', navigated: true };
        return { submitted: false, code: codeFor(cause), reason: message.slice(0, 160) };
      }
    }
    return { submitted: false, code: codes.SUBMIT_UNCONFIRMED,
      reason: result?.prevented ? 'the page cancelled the submit event'
        : (result?.reason || 'the field is not inside a submittable form') };
  }
  async #pointerClick(point) {
    const send = (type, extra = {}) => this.#input('Input.dispatchMouseEvent', {
      type, x: point.x, y: point.y, button: 'none', clickCount: 0, modifiers: 0, ...extra
    });
    await send('mouseMoved');
    await send('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
    await send('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
  }
  async act(identity, action, args = {}, options = {}) {
    const settle = options.settle === true;
    await this.#prepare(identity);
    const normalized = { tap: 'click' }[action] || action;
    const allowDisabled = ['hover', 'scrollintoview'].includes(normalized);
    const entry = await this.#entry(identity, normalized === 'drag' ? args.source : args.ref, { allowDisabled });
    if (normalized === 'drag') {
      const target = await this.#entry(identity, args.target);
      if (target.context !== entry.context || target.frame !== entry.frame || target.origin !== entry.origin)
        throw new Error('Drag requires source and target in the same frame');
      await this.#verify(identity);
      const result = await this.#dispatchPointer(entry, normalized, target) || await this.#callDrag(entry, target);
      await this.#afterAction(identity, settle);
      return result;
    }
    if (['fill', 'type'].includes(normalized) && typeof args.text !== 'string') throw new Error('Text must be a string');
    if (['select', 'multi-select'].includes(normalized) &&
        typeof args.value !== 'string' && !(Array.isArray(args.values) && args.values.every(value => typeof value === 'string')))
      throw new Error('Select requires a value or string values');
    await this.#verify(identity);
    // Native key events are the default for `type`; `fill` opts in with humanize, and
    // high-risk sites default `fill` to per-key typing as well. The value setter stays
    // below as the reliable fallback when CDP input is unavailable.
    if (['fill', 'type'].includes(normalized)) {
      const humanize = args.humanize === false ? false
        : args.humanize === true || this.#humanize || normalized === 'type';
      if (humanize) {
        const original = normalized === 'type'
          ? String((await this.#callElement(entry, 'inspect', { kind: 'value' }))?.value ?? '')
          : '';
        const expected = normalized === 'type' ? original + args.text : args.text;
        // Word/sentence gaps and Shift-held characters belong to the high-risk mode only:
        // an explicit `humanize: true` asks for them, everything else keeps the fast path.
        const natural = args.humanize === true || this.#humanize;
        const typed = await this.#typeText(entry, args.text, { replace: normalized === 'fill', expected, natural });
        if (typed === true) {
          await this.#afterAction(identity, settle);
          return { ok: true, humanized: true };
        }
        if (typed === 'partial') {
          const result = await this.#callElement(entry, 'fill', {
            text: normalized === 'type' ? original + args.text : args.text
          });
          await this.#afterAction(identity, settle);
          return { ...result, humanized: true, recovered: true };
        }
      }
    }
    if (['check', 'uncheck'].includes(normalized)) {
      const toggled = await this.#toggleByClick(entry, normalized, args);
      if (toggled) {
        await this.#afterAction(identity, settle);
        return toggled;
      }
    }
    const native = ['hover', 'dblclick', 'click'].includes(normalized);
    if (normalized === 'click') await this.#callElement(entry, 'safe');
    const result = native ?
      (await this.#dispatchPointer(entry, normalized, undefined, args) || await this.#callElement(entry, normalized, args)) :
      await this.#callElement(entry, normalized, args);
    await this.#afterAction(identity, settle);
    return result;
  }
}
