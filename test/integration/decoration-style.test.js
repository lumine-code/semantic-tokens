const { describe, beforeEach, afterEach, it } = require("node:test");
let tick;
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  tick = (ms) => t.mock.timers.tick(ms);
});
const assert = require("node:assert/strict");
const path = require("path");
const { CompositeDisposable, Disposable } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

describe("semantic token decoration styles", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, mainModule, disposables;

  beforeEach(async () => {
    disposables = new CompositeDisposable();
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);
    editor = await lumine.workspace.open();
    editor.setText("oldFunction();");
    tick(editor.getBuffer().stoppedChangingDelay + 1);

    // Both decorations share one span, and packages of equal stylesheet
    // priority load in activation order. Reproduce linter activating first.
    disposables.add(
      lumine.styles.addStyleSheet(".linter-text { text-decoration: underline dashed; }", {
        priority: 0,
      }),
    );
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    lumine.config.set("semantic-tokens.enabled", true);
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("semantic-tokens");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  it("preserves a linter underline on the same span as a deprecated semantic token", async () => {
    const marker = editor.markBufferRange([
      [0, 0],
      [0, 11],
    ]);
    const decoration = editor.decorateMarker(marker, { type: "text", class: "linter-text" });
    disposables.add(
      new Disposable(() => {
        decoration.destroy();
        marker.destroy();
      }),
      mainModule.consumeSemanticTokens({
        semanticTokens: () => [
          { row: 0, column: 0, length: 11, type: "function", modifiers: ["deprecated"] },
        ],
      }),
    );
    for (let i = 0; i < 40; i++) await Promise.resolve();

    const span = editor.getElement().querySelector(".line .semantic-tokens-strike");
    assert.notEqual(span, null);
    assert.equal(span.classList.contains("linter-text"), true);
    const style = getComputedStyle(span);
    assert.equal(style.textDecorationLine, "underline");
    assert.equal(style.textDecorationStyle, "dashed");
    assert.ok(style.backgroundImage.includes("linear-gradient"));
  });
});
