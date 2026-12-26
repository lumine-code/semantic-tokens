const { describe, beforeEach, afterEach, it } = require("node:test");
let tick;
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  tick = (ms) => t.mock.timers.tick(ms);
});
const assert = require("node:assert/strict");
const path = require("path");
const { CompositeDisposable } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

async function microtasks() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe("semantic token range tracking integration", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, mainModule, manager, disposables;

  beforeEach(async () => {
    const element = lumine.workspace.getElement();
    element.style.width = "800px";
    element.style.height = "400px";
    globalThis.attachToDOM(element);
    editor = await lumine.workspace.open();
    editor.setText("spri\nfunc\n");
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    disposables = new CompositeDisposable();
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    lumine.config.set("semantic-tokens.enabled", true);
    await microtasks();
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("semantic-tokens");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  async function classify(tokens) {
    let initial = true;
    disposables.add(
      mainModule.consumeSemanticTokens({
        grammarScopes: [editor.getGrammar().scopeName],
        semanticTokens() {
          if (!initial) return new Promise(() => {});
          initial = false;
          return tokens;
        },
      }),
    );
    await microtasks();
    return manager.states.get(editor);
  }

  it("uses ordinary markers with a package-owned layer policy", async () => {
    const state = await classify([{ row: 0, column: 0, length: 4, type: "enum" }]);
    assert.equal(typeof state.layer.getRangeTracker(), "function");
    const [marker] = state.markers;
    assert.equal(marker.getInvalidationStrategy(), "never");
    assert.equal(marker.isExclusive(), true);
    editor.getBuffer().insert([0, 4], "_");
    await microtasks();
    assert.deepEqual(state.markers, [marker]);
    assert.deepEqual(marker.getBufferRange().serialize(), [
      [0, 0],
      [0, 5],
    ]);
    assert.equal(marker.isValid(), true);
  });

  it("keeps cached and visible ranges equal through splits and temporary deletion", async () => {
    editor.setText("spri\nfunc\n" + "\n".repeat(6000));
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    const state = await classify([
      { row: 0, column: 0, length: 4, type: "enum" },
      { row: 1, column: 0, length: 4, type: "function" },
    ]);
    const [first, removed] = state.markers;
    const buffer = editor.getBuffer();
    buffer.transact(() => {
      buffer.delete([
        [1, 0],
        [1, 4],
      ]);
      buffer.insert([1, 0], "func");
      buffer.insert([0, 2], "\n");
    });
    await microtasks();
    assert.equal(removed.isDestroyed(), true);
    assert.deepEqual(state.markers, [first]);
    assert.deepEqual(
      state.cachedTokens.map(({ row, column, length }) => [row, column, length]),
      [[0, 0, 2]],
    );
    assert.deepEqual(first.getBufferRange().serialize(), [
      [0, 0],
      [0, 2],
    ]);
    assert.equal(buffer.getTextInRange(first.getBufferRange()), "sp");
    assert.equal(state.layerDecoration.overridePropertiesByMarker.size, 1);
  });

  it("releases the runtime callback and creates one for the current package generation", async () => {
    const state = await classify([{ row: 0, column: 0, length: 4, type: "enum" }]);
    const previousLayer = state.layer;
    const previousTracker = previousLayer.getRangeTracker();
    const previousManager = manager;
    await lumine.packages.unloadPackage("semantic-tokens");
    assert.equal(previousLayer.isDestroyed(), true);
    assert.equal(previousLayer.getRangeTracker(), null);
    assert.ok(previousManager.states.size === 0);
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    const current = await classify([{ row: 0, column: 0, length: 4, type: "enum" }]);
    assert.notEqual(current.layer.getRangeTracker(), previousTracker);
    editor.getBuffer().insert([0, 2], "\n");
    await microtasks();
    assert.deepEqual(current.markers[0].getBufferRange().serialize(), [
      [0, 0],
      [0, 2],
    ]);
  });
});
