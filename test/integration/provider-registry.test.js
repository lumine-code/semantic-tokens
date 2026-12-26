const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

describe("semantic-tokens provider ownership", () => {
  let registry, disposables, emitter, provider;

  beforeEach(async (t) => {
    const pack = await lumine.packages.activatePackage("semantic-tokens");
    registry = pack.mainModule.manager.registry;
    disposables = new CompositeDisposable();
    emitter = new Emitter();
    provider = {
      semanticTokens: () => [],
      onDidInvalidate: t.mock.fn((callback) => emitter.on("invalidate", callback)),
    };
  });

  afterEach(async () => {
    disposables.dispose();
    emitter.dispose();
    await lumine.packages.deactivatePackage("semantic-tokens");
  });

  function publish(value = provider) {
    const edge = lumine.packages.serviceHub.provide("semantic-tokens.provider", "1.0.0", value);
    disposables.add(edge);
    return edge;
  }

  it("keeps one provider and one invalidation subscription for duplicate hub payloads", (t) => {
    const first = publish();
    const second = publish();
    const invalidate = t.mock.fn();
    disposables.add(registry.onDidInvalidate(invalidate));
    const editor = { getGrammar: () => ({ scopeName: "source.js" }) };
    assert.deepEqual(registry.getAllProvidersForEditor(editor), [provider]);
    assert.equal(provider.onDidInvalidate.mock.callCount(), 1);
    emitter.emit("invalidate", { editor });
    assert.deepEqual(
      invalidate.mock.calls.map((call) => call.arguments),
      [[{ provider, editor }]],
    );
    first.dispose();
    invalidate.mock.resetCalls();
    emitter.emit("invalidate");
    assert.deepEqual(
      invalidate.mock.calls.map((call) => call.arguments),
      [[{ provider, editor: null }]],
    );
    second.dispose();
    invalidate.mock.resetCalls();
    emitter.emit("invalidate");
    assert.equal(invalidate.mock.callCount(), 0);
    assert.deepEqual(registry.getAllProvidersForEditor(editor), []);
  });

  it("ignores an old lease after explicit removal and registration of the same payload", (t) => {
    const old = registry.addProvider(provider);
    disposables.add(old);
    registry.removeProvider(provider);
    disposables.add(registry.addProvider(provider));
    old.dispose();
    const invalidate = t.mock.fn();
    disposables.add(registry.onDidInvalidate(invalidate));
    emitter.emit("invalidate");
    assert.deepEqual(
      invalidate.mock.calls.map((call) => call.arguments),
      [[{ provider, editor: null }]],
    );
  });

  it("releases every duplicate lease's listener when the registry is disposed", () => {
    disposables.add(registry.addProvider(provider), registry.addProvider(provider));
    registry.dispose();
    assert.ok(emitter.listenerCountForEventName("invalidate") === 0);
  });

  it("disposes a subscription returned after the registry retires reentrantly", (t) => {
    const disposed = t.mock.fn();
    provider.onDidInvalidate.mock.mockImplementation(() => {
      registry.dispose();
      return new Disposable(disposed);
    });
    disposables.add(registry.addProvider(provider));
    assert.equal(disposed.mock.callCount(), 1);
    assert.deepEqual(registry.providers, []);
  });

  it("reads changing grammar scopes and preserves equal-priority registration order", () => {
    let scopes = ["source.js"];
    Object.defineProperty(provider, "grammarScopes", { get: () => scopes });
    const second = { semanticTokens: () => [], priority: 0 };
    publish();
    publish(second);
    const editor = { getGrammar: () => ({ scopeName: "source.js" }) };
    assert.deepEqual(registry.getAllProvidersForEditor(editor), [provider, second]);
    scopes = ["source.python"];
    assert.deepEqual(registry.getAllProvidersForEditor(editor), [second]);
  });
});
