const { describe, beforeEach, afterEach, it } = require("node:test");
let tick;
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  tick = (ms) => t.mock.timers.tick(ms);
});
const assert = require("node:assert/strict");
describe("semantic provider range mode ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, providers;
  const tokens = (type) => [{ row: 0, column: 0, length: 4, type }];
  async function flush() {
    for (let index = 0; index < 50; index++) await Promise.resolve();
  }
  function provide(provider) {
    const lease = lumine.packages.serviceHub.provide("semantic-tokens.provider", "1.0.0", provider);
    providers.push(lease);
    return lease;
  }
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("word");
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    main = (await lumine.packages.activatePackage("semantic-tokens")).mainModule;
    providers = [];
  });
  afterEach(async () => {
    for (const provider of providers) provider.dispose();
    await lumine.packages.deactivatePackage("semantic-tokens");
    editor.destroy();
  });
  it("asks a new higher-priority full provider after a range provider classified the editor", async (t) => {
    const ranged = {
      priority: 1,
      semanticTokens: () => null,
      semanticTokensInRange: () => tokens("string"),
    };
    provide(ranged);
    await flush();
    assert.equal(main.manager.states.get(editor).provider, ranged);
    const full = {
      priority: 2,
      semanticTokens: t.mock.fn(
        ((value) => () => {
          return value;
        })(tokens("keyword")),
      ),
    };
    provide(full);
    await flush();
    assert.ok(full.semanticTokens.mock.callCount() > 0);
    assert.equal(main.manager.states.get(editor).provider, full);
    assert.equal(
      editor
        .getElement()
        .querySelector(".line .semantic-tokens")
        ?.classList.contains("syntax--keyword"),
      true,
    );
  });
  it("uses a full-only fallback after the active range provider is withdrawn", async (t) => {
    const full = {
      priority: 1,
      semanticTokens: t.mock.fn(
        ((value) => () => {
          return value;
        })(tokens("keyword")),
      ),
    };
    const ranged = {
      priority: 2,
      semanticTokens: () => null,
      semanticTokensInRange: () => tokens("string"),
    };
    provide(full);
    const lease = provide(ranged);
    await flush();
    assert.equal(main.manager.states.get(editor).provider, ranged);
    full.semanticTokens.mock.resetCalls();
    lease.dispose();
    await flush();
    assert.ok(full.semanticTokens.mock.callCount() > 0);
    assert.equal(main.manager.states.get(editor).provider, full);
    assert.equal(
      editor
        .getElement()
        .querySelector(".line .semantic-tokens")
        ?.classList.contains("syntax--keyword"),
      true,
    );
  });
});
