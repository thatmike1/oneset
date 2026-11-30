// loaded before every test file: hushes the mount's startup line, which every doors() call
// without a base prints; test/door-paths.test.ts checks the line itself
const warn = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  if (typeof args[0] === "string" && /^oneset: .* answers \//.test(args[0])) return;
  warn(...args);
};
