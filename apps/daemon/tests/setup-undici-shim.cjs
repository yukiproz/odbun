// jsdom 31 unconditionally builds an undici decompress interceptor in its
// constructor. Under the Bun runtime `require('undici')` resolves to Bun's
// built-in undici, whose `interceptors` lacks `decompress`, so every
// `new JSDOM()` (and every vitest jsdom environment) throws before any test
// runs. Install an identity interceptor: test subresources are local, so
// there is nothing to decompress. No-op under Node, where the real undici
// package provides decompress. Loaded via BUN_OPTIONS --preload from
// vitest.config.ts so it lands in worker processes before the jsdom
// environment is created; also harmless if required directly.
try {
  const undici = require('undici');
  if (undici.interceptors && typeof undici.interceptors.decompress !== 'function') {
    undici.interceptors.decompress = () => (dispatch) => (options, handler) =>
      dispatch(options, handler);
  }
} catch {
  // undici not resolvable in this process; jsdom will surface its own error.
}
