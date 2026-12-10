import { createRhythm, profiles } from './humanize.js';
import { codes, TabError, codeFor } from './errors.js';

const keyNames = {
  Enter:{ key:'Enter', code:'Enter', keyCode:13 }, Tab:{ key:'Tab', code:'Tab', keyCode:9 },
  Escape:{ key:'Escape', code:'Escape', keyCode:27 }, Backspace:{ key:'Backspace', code:'Backspace', keyCode:8 },
  Delete:{ key:'Delete', code:'Delete', keyCode:46 }, Home:{ key:'Home', code:'Home', keyCode:36 },
  End:{ key:'End', code:'End', keyCode:35 }, PageUp:{ key:'PageUp', code:'PageUp', keyCode:33 },
  PageDown:{ key:'PageDown', code:'PageDown', keyCode:34 }, ArrowLeft:{ key:'ArrowLeft', code:'ArrowLeft', keyCode:37 },
  ArrowUp:{ key:'ArrowUp', code:'ArrowUp', keyCode:38 }, ArrowRight:{ key:'ArrowRight', code:'ArrowRight', keyCode:39 },
  ArrowDown:{ key:'ArrowDown', code:'ArrowDown', keyCode:40 }, Space:{ key:' ', code:'Space', keyCode:32, text:' ' }
};
const modifierBits = { Alt:1, Control:2, Meta:4, Shift:8 };
// Modifier key metadata for the full chord sequence. DOM keydown carries the modifier's
// own bit; its keyup drops that bit because the key is already released.
const modifierKeys = {
  Alt:{ key:'Alt', code:'AltLeft', keyCode:18 },
  Control:{ key:'Control', code:'ControlLeft', keyCode:17 },
  Meta:{ key:'Meta', code:'MetaLeft', keyCode:91 },
  Shift:{ key:'Shift', code:'ShiftLeft', keyCode:16 }
};
const modifierOrder = ['Control', 'Alt', 'Shift', 'Meta'];
const dwellRange = profiles.natural.key.dwell;
const chordExtraRange = profiles.natural.key.chordExtra;
// Punctuation carries the US-layout key code; charCodeAt would report the character code
// instead and make a period look like Delete to page listeners.
for (const [character, [code, keyCode, modifiers]] of Object.entries({
  '.':['Period',190], ',':['Comma',188], '/':['Slash',191], ';':['Semicolon',186], "'":['Quote',222],
  '[':['BracketLeft',219], ']':['BracketRight',221], '\\':['Backslash',220], '-':['Minus',189], '=':['Equal',187],
  '`':['Backquote',192],
  '!':['Digit1',49,8], '@':['Digit2',50,8], '#':['Digit3',51,8], '$':['Digit4',52,8], '%':['Digit5',53,8],
  '^':['Digit6',54,8], '&':['Digit7',55,8], '*':['Digit8',56,8], '(':['Digit9',57,8], ')':['Digit0',48,8],
  '_':['Minus',189,8], '+':['Equal',187,8], '{':['BracketLeft',219,8], '}':['BracketRight',221,8],
  '|':['Backslash',220,8], ':':['Semicolon',186,8], '"':['Quote',222,8], '<':['Comma',188,8],
  '>':['Period',190,8], '?':['Slash',191,8], '~':['Backquote',192,8]
})) keyNames[character] = { key:character, code, keyCode, ...(modifiers && { modifiers }) };
function keyData(input) {
  const parts = String(input || '').split('+').filter(Boolean);
  const name = parts.at(-1) || '';
  const modifiers = parts.slice(0, -1).reduce((value, item) => value | (modifierBits[item] || 0), 0);
  const known = keyNames[name] || (/^[a-zA-Z0-9]$/.test(name) ? {
    key:name, code:/[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : `Digit${name}`, keyCode:name.toUpperCase().charCodeAt(0)
  } : null);
  if (!known) throw new TabError(codes.UNSUPPORTED_KEY, `Unsupported key: ${name}`);
  return { ...known, modifiers: modifiers | (known.modifiers || 0) };
}

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// Both focused typing and ref-based typing use this module. Element selection and value
// verification belong to the caller; key codes, IME commits and pacing belong here.
export class NativeInput {
  #send;
  #timeout;
  #pause;
  #rhythm;
  #natural;
  constructor(send, { timeoutMs = 2500, pause = sleep, rhythm = null, natural = false } = {}) {
    this.#send = send;
    this.#timeout = timeoutMs;
    this.#pause = pause;
    this.#rhythm = rhythm || createRhythm();
    this.#natural = natural;
  }
  async dispatch(method, args, timeoutMs = this.#timeout) {
    let timer;
    try {
      return await Promise.race([
        this.#send(method, args),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new TabError(codes.COMMAND_TIMEOUT,
            `${method.replace(/^Input\./, '')} stalled; the tab is not processing input`)), timeoutMs);
          timer?.unref?.();
        })
      ]);
    } finally { clearTimeout(timer); }
  }
  async press(key, { natural = this.#natural } = {}) {
    const data = keyData(key);
    const base = this.#key(data);
    if (!natural) {
      await this.dispatch('Input.dispatchKeyEvent', { type:'keyDown', ...base, ...(data.text && { text:data.text }) });
      await this.dispatch('Input.dispatchKeyEvent', { type:'keyUp', ...base });
      return { ok:true, key };
    }
    // A chord is held the way a person holds it: modifiers go down in a fixed order,
    // the target key taps with the full mask, then modifiers come up in reverse.
    const parts = String(key || '').split('+').filter(Boolean);
    const modifiers = [...new Set(parts.slice(0, -1).filter(item => modifierKeys[item]))]
      .sort((left, right) => modifierOrder.indexOf(left) - modifierOrder.indexOf(right));
    let mask = data.modifiers;
    for (const modifier of modifiers) {
      mask |= modifierBits[modifier];
      await this.#modifier(modifier, 'keyDown', mask);
    }
    const applied = this.#key({ ...data, modifiers: mask });
    await this.dispatch('Input.dispatchKeyEvent', { type:'keyDown', ...applied, ...(data.text && { text:data.text }) });
    await this.#pause(this.#rhythm.uniform(dwellRange[0], dwellRange[1]));
    await this.dispatch('Input.dispatchKeyEvent', { type:'keyUp', ...applied });
    if (modifiers.length) {
      // The modifier has to stay down longer than the target key's dwell.
      await this.#pause(this.#rhythm.uniform(chordExtraRange[0], chordExtraRange[1]));
      for (const modifier of [...modifiers].reverse()) {
        mask &= ~modifierBits[modifier];
        await this.#modifier(modifier, 'keyUp', mask);
      }
    }
    return { ok:true, key, humanized:true };
  }
  #key(data) {
    return { key:data.key, code:data.code, windowsVirtualKeyCode:data.keyCode,
      nativeVirtualKeyCode:data.keyCode, modifiers:data.modifiers };
  }
  #modifier(name, type, modifiers) {
    const meta = modifierKeys[name];
    return this.dispatch('Input.dispatchKeyEvent', { type, key:meta.key, code:meta.code,
      windowsVirtualKeyCode:meta.keyCode, nativeVirtualKeyCode:meta.keyCode, modifiers });
  }
  async type(text, { humanize = true, natural = this.#natural } = {}) {
    const characters = [...text];
    let typed = 0, burst = 0, burstLength = 3 + this.#rhythm.int(0, 5);
    try {
      for (let index = 0; index < characters.length;) {
        const character = characters[index];
        const ascii = /^[\x20-\x7e]$/.test(character) || character === '\n';
        if (ascii) {
          // Literal '+' is a character here, whereas press('Control+a') accepts a chord.
          const data = keyNames[character] || keyData(character === '\n' ? 'Enter' : character === ' ' ? 'Space' : character);
          const base = this.#key(data);
          // Uppercase letters only carry a Shift modifier when the natural path builds
          // the event; shifted punctuation already has mask 8 from keyNames.
          const shift = natural && ((base.modifiers & 8) === 8 || /^[A-Z]$/.test(character));
          const event = shift ? { ...base, modifiers:base.modifiers | 8 } : base;
          if (shift) await this.#modifier('Shift', 'keyDown', 8);
          await this.dispatch('Input.dispatchKeyEvent', { type:'keyDown', ...event, text:character });
          typed++;
          index++;
          if (natural) await this.#pause(this.#rhythm.uniform(dwellRange[0], dwellRange[1]));
          await this.dispatch('Input.dispatchKeyEvent', { type:'keyUp', ...event });
          if (shift) {
            await this.#pause(this.#rhythm.uniform(chordExtraRange[0], chordExtraRange[1]));
            await this.#modifier('Shift', 'keyUp', 0);
          }
        } else {
          // IME commits contain 2-6 characters, stopping before an ASCII key.
          const cap = index + 2 + this.#rhythm.int(0, 4);
          let end = index + 1;
          while (end < characters.length && end < cap && !/^[\x20-\x7e\n]$/.test(characters[end])) end++;
          await this.dispatch('Input.insertText', { text:characters.slice(index, end).join('') });
          typed += end - index;
          index = end;
        }
        if (!humanize || index >= characters.length) continue;
        burst++;
        if (natural) {
          // Between-key gaps come from the seeded log-normal: a slow median with a long
          // tail, not a fixed cadence. Sentence and word boundaries stretch it.
          const kind = /[.!?…。！？]/.test(character) ? 'sentence'
            : /[\s,;:、，；：\n]/.test(character) ? 'word' : 'char';
          if (kind !== 'char') {
            burst = 0;
            burstLength = 3 + this.#rhythm.int(0, 5);
          }
          await this.#pause(this.#rhythm.keyGap(kind));
          continue;
        }
        if (ascii && burst < burstLength && !/[\s.!?…:;,、。！？；：，\n]/.test(character)) {
          await this.#pause(this.#rhythm.uniform(3, 14));
        } else {
          burst = 0;
          burstLength = 3 + this.#rhythm.int(0, 5);
          await this.#pause(this.#rhythm.uniform(0, 1) < 0.1
            ? this.#rhythm.uniform(140, 380) : this.#rhythm.uniform(55, 250));
        }
      }
      return typed;
    } catch (cause) {
      const error = new TabError(codeFor(cause), cause.message, cause);
      error.typed = typed;
      throw error;
    }
  }
}
