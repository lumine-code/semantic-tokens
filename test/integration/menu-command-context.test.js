const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const packageRoot = path.join(__dirname, "../..");

describe("semantic-tokens menu commands in captured presentation contexts", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let first, second, firstPane, notebook, captured;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      if (!(typeof lumine.shell[method]?.mock?.callCount === "function"))
        t.mock.method(lumine.shell, method, async () => {});
    if (!(typeof lumine.application.openWindow?.mock?.callCount === "function"))
      t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    first = await lumine.workspace.open();
    firstPane = lumine.workspace.paneForItem(first);
    second = lumine.workspace.buildTextEditor();
    await lumine.packages.activatePackage(packageRoot);
    const ScopeDescriptor = second.getRootScopeDescriptor().constructor;
    t.mock.method(
      second,
      "getRootScopeDescriptor",
      ((value) => () => {
        return value;
      })(new ScopeDescriptor({ scopes: ["source.menu-context"] })),
    );
    lumine.config.set("semantic-tokens.enabled", true);
    lumine.config.set("semantic-tokens.enabled", true, { scopeSelector: ".source.menu-context" });
    captured = t.mock.method(lumine.notifications, "addWarning", () => {});
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("semantic-tokens");
    await lumine.workspace.discardEditorWindows();
    if (notebook) await lumine.workspace.paneForItem(notebook)?.destroyItem(notebook);
    first?.destroy();
    second?.destroy();
    first = second = firstPane = notebook = captured = null;
  });

  it("keeps the invoking window document when the global active editor is elsewhere", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    firstPane.activate();
    firstPane.activateItem(first);
    const button = extra.getDocument().createElement("button");
    extra.getElement().appendChild(button);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);

    await lumine.commands.dispatch(button, "semantic-tokens:toggle");

    assert.equal(lumine.config.get("semantic-tokens.enabled"), false);
    assert.equal(captured.mock.callCount(), 1);
    assert.ok(captured.mock.calls[0].arguments[0].includes("stay on for this language"));
  });

  it("uses a captured notebook cell from a non-editor command target", async () => {
    const element = document.createElement("div");
    const button = document.createElement("button");
    element.appendChild(button);
    notebook = {
      element,
      getTitle: () => "Command Context Notebook",
      getActiveEmbeddedTextEditor: () => second,
    };
    const pane = firstPane.splitRight();
    pane.activateItem(notebook, { activatePane: true });
    firstPane.activate();
    firstPane.activateItem(first);
    const context = lumine.workspace.resolveCommandContext(button);
    assert.equal(context.editor, undefined);
    assert.equal(context.embeddedEditor, second);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);

    await lumine.commands.dispatch(button, "semantic-tokens:toggle");

    assert.equal(lumine.config.get("semantic-tokens.enabled"), false);
    assert.equal(captured.mock.callCount(), 1);
    assert.ok(captured.mock.calls[0].arguments[0].includes("stay on for this language"));
  });

  it("does not select a shared main editor when the invoking presentation has no document", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    firstPane.activate();
    firstPane.activateItem(first);
    const button = extra.getDocument().createElement("button");
    extra.getElement().appendChild(button);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);
    const ScopeDescriptor = first.getRootScopeDescriptor().constructor;
    t.mock.method(
      first,
      "getRootScopeDescriptor",
      ((value) => () => {
        return value;
      })(new ScopeDescriptor({ scopes: ["source.main-context"] })),
    );
    lumine.config.set("semantic-tokens.enabled", true, { scopeSelector: ".source.main-context" });

    await lumine.commands.dispatch(button, "semantic-tokens:toggle");

    assert.equal(captured.mock.callCount(), 0);
  });
});
