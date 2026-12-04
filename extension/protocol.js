// The extension ships separately from the npm package, so it cannot read package.json.
// This is the extension's only protocol literal; test/version.test.js asserts it equals the
// host's `tabFerre.protocol`. A mismatch makes both sides refuse to talk to each other.
export const protocolVersion = 2;
