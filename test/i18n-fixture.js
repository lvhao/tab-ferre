import { readFileSync } from 'node:fs';

export function i18n(locale = 'zh_CN') {
  const messages = JSON.parse(readFileSync(new URL(`../extension/_locales/${locale}/messages.json`, import.meta.url)));
  return {
    getUILanguage: () => locale.replace('_', '-'),
    getMessage(key, substitutions = []) {
      const entry = messages[key];
      if (!entry) return '';
      let value = entry.message;
      for (const [name, placeholder] of Object.entries(entry.placeholders || {})) {
        const index = Number(String(placeholder.content).replace(/\$/g, '')) - 1;
        value = value.replaceAll(`$${name.toUpperCase()}$`, substitutions[index] ?? '');
      }
      return value;
    }
  };
}
