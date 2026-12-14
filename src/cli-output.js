// Result formatting for the CLI. Agents run the CLI from scripts and pipes, where the indented
// form costs 30-37% more bytes than compact JSON for the same result; a person at a terminal
// keeps the readable form. Strings (guide, install-guide) are printed as they are.

export const serializeResult = (result, stream = process.stdout) =>
  typeof result === 'string' ? result : JSON.stringify(result, null, stream?.isTTY ? 2 : undefined);
