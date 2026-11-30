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
  constructor(send, { timeoutMs = 2500, pause = sleep } = {}) {
    this.#send = send;
    this.#timeout = timeoutMs;
    this.#pause = pause;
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
  async press(key) {
    const data = keyData(key);
    const base = this.#key(data);
    await this.dispatch('Input.dispatchKeyEvent', { type:'keyDown', ...base, ...(data.text && { text:data.text }) });
    await this.dispatch('Input.dispatchKeyEvent', { type:'keyUp', ...base });
    return { ok:true, key };
  }
  #key(data) {
    return { key:data.key, code:data.code, windowsVirtualKeyCode:data.keyCode,
      nativeVirtualKeyCode:data.keyCode, modifiers:data.modifiers };
  }
  async type(text, { humanize = true } = {}) {
    const characters = [...text];
    let typed = 0, burst = 0, burstLength = 3 + Math.floor(Math.random() * 6);
    try {
      for (let index = 0; index < characters.length;) {
        const character = characters[index];
        const ascii = /^[\x20-\x7e]$/.test(character) || character === '\n';
        if (ascii) {
          // Literal '+' is a character here, whereas press('Control+a') accepts a chord.
          const data = keyNames[character] || keyData(character === '\n' ? 'Enter' : character === ' ' ? 'Space' : character);
          const base = this.#key(data);
          await this.dispatch('Input.dispatchKeyEvent', { type:'keyDown', ...base, text:character });
          typed++;
          index++;
          await this.dispatch('Input.dispatchKeyEvent', { type:'keyUp', ...base });
        } else {
          // IME commits contain 2-6 characters, stopping before an ASCII key.
          const cap = index + 2 + Math.floor(Math.random() * 5);
          let end = index + 1;
          while (end < characters.length && end < cap && !/^[\x20-\x7e\n]$/.test(characters[end])) end++;
          await this.dispatch('Input.insertText', { text:characters.slice(index, end).join('') });
          typed += end - index;
          index = end;
        }
        if (!humanize || index >= characters.length) continue;
        burst++;
        if (ascii && burst < burstLength && !/[\s.!?…:;,、。！？；：，\n]/.test(character)) {
          await this.#pause(3 + Math.random() * 11);
        } else {
          burst = 0;
          burstLength = 3 + Math.floor(Math.random() * 6);
          await this.#pause(Math.random() < 0.1 ? 140 + Math.random() * 240 : 55 + Math.random() * 195);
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
