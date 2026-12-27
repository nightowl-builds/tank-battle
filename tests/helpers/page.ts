// humans.ts listens on the page as it loads. The tests have no page, so a silent one stands in.
// Import this first.
Object.assign(globalThis, {
  addEventListener() {},
  document: { addEventListener() {} },
});
