# semantic-tokens.provider

Supplies the classification of the identifiers rendered over the grammar's highlighting.

|             |                                                                     |
| ----------- | ------------------------------------------------------------------- |
| Version     | `1.0.0`                                                             |
| Provided by | `provideSemanticTokens()` returning one provider                    |
| Consumed by | `consumeSemanticTokens(provider)` returning a `Disposable`          |
| Owner       | [`semantic-tokens`](https://github.com/lumine-code/semantic-tokens) |

If your tokens come from a language server, register an adapter with `ide` instead — it already provides this service on every adapter's behalf. Implement this directly only for a source that is not LSP: a compiler you already run, an index of your own.

Edit tracking uses immutable text sources and exact UTF-16 extents. Insertions up to 64 Ki UTF-16 units can extend an existing identifier classification optimistically. Larger insertions retire classifications touching the insertion until a fresh provider result arrives; unaffected tokens still move by the exact edit geometry. This bounds work during editing without flattening a bulk replacement.

## Registration

In your `package.json`:

```json
{
  "providedServices": {
    "semantic-tokens.provider": {
      "versions": { "1.0.0": "provideSemanticTokens" }
    }
  }
}
```

## Contract

```ts
type SemanticTokensProvider = {
  semanticTokens(
    editor: TextEditor,
    options?: { signal: AbortSignal; preferRange: boolean },
  ): Promise<SemanticToken[] | null> | SemanticToken[] | null;
  semanticTokensInRange?(
    editor: TextEditor,
    range: [number, number],
    options?: { signal: AbortSignal },
  ): Promise<SemanticToken[] | null> | SemanticToken[] | null;
  onDidInvalidate?(callback: (event: { editor?: TextEditor }) => void): Disposable;
  grammarScopes?: string[] | Set<string>;
  priority?: number;
};

type SemanticToken = {
  row: number;
  column: number;
  length: number;
  type: string | null;
  modifiers?: string[];
};
```

Required members:

| Member                   | Description                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `semanticTokens(editor)` | Every token in the buffer, or `null` when you cannot classify the whole document. See Modes. |

Optional members:

| Member                                 | Description                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `semanticTokensInRange(editor, range)` | The tokens inside the row range. Leaving it out, or returning `null`, means you cannot serve ranges. |
| `onDidInvalidate(callback)`            | Announce that your tokens went stale. Pass `{editor}` to refetch one, nothing to refetch all.        |
| `grammarScopes`                        | Scope names you serve. **Omitting it means every grammar.** May be a getter — see Behavior.          |
| `priority`                             | Decides who classifies an editor when several could. Defaults to `0`; `ide` uses `2`.                |

A token is **single-line**: `row` and `column` are buffer coordinates, and `length` counts characters from there. A zero length renders nothing and is skipped. Tokens may arrive in any order but must not overlap — an overlap makes two classifications share one span, which is a classification neither of them sent.

`type` is a name, not an index: `"keyword"`, `"parameter"`, `"enumMember"`. The standard names are the ones LSP defines, and each maps to the `syntax--*` classes a grammar would put on the same construct, so a theme colors semantic tokens without knowing they exist. A name outside that set — or `null` — renders unclassified rather than wrongly classified.

`modifiers` are names too, and only two of them draw anything today: `deprecated` strikes the token through, and `defaultLibrary` marks it as `syntax--support`. Send the rest anyway; they cost nothing and a later release may spell them.

## Modes

The consumer passes an abort signal for each request. It aborts that signal when the editor changes or a newer request takes over. Providers may forward it to their backend.

For a covered tab, the consumer retires an invalidated response immediately and combines notifications received before the next turn. It still refreshes in the background. Revealing the tab or requesting an explicit refresh starts that work immediately. The previous complete index stays available while a large replacement is being built.

- **Whole document** is the default, and `semanticTokens(editor)` is asked.
- **Cached viewport** is what a large file gets — past 5000 lines, or once a whole-document answer came back with more than 20000 tokens. The full answer is cached, and only tokens covering the screen plus a margin receive markers. Scrolling applies the cached classification synchronously, without another provider request.
- **Remote viewport** is used when `semanticTokens(editor)` returns `null`. The consumer passes `preferRange: false` even for large files so a provider supporting both modes can supply the full classification once. If the provider declines, `semanticTokensInRange(editor, [startBufferRow, endBufferRow])` receives an inclusive row range covering the screen plus a margin. Scrolling requests newly visible rows after it settles for 150 ms.

Remote viewport mode keeps using range requests for that editor as long as the provider serves ranges. Scrolling, folding, and viewport changes ask for the rows that came into view, including while the first range request is pending. If the provider declines the range, the consumer tries its whole-document method again.

A provider that only serves whole documents also works in large files: cached viewport rendering limits the marker count independently of its ability to serve ranges. A provider that declines both modes steps aside so another provider may serve the editor. An unsupported range request does not make remote viewport mode sticky, so a provider that gains capabilities later can be tried again.

## Return outcomes

Three answers, and each says something different about what is already on screen:

| Return             | Meaning                                                       | What happens                                                        |
| ------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| An array           | This is the classification.                                   | Rendered, replacing what was there.                                 |
| `null`             | You cannot serve this editor now — no session, no support.    | The next provider is asked; if none serves, the tokens are cleared. |
| A rejected promise | Something failed transiently: a server reindexing, a timeout. | What is on screen stays until the next fetch.                       |

Reserve `null` for "there is genuinely nothing here". Returning it where a rejection belongs makes the highlighting blink out whenever a server is busy.

## Minimal example

```js
module.exports = {
  provideSemanticTokens() {
    return {
      grammarScopes: ["source.mylang"],
      async semanticTokens(editor) {
        const symbols = await classify(editor.getText());
        return symbols.map(({ row, column, name, kind, isDeprecated }) => ({
          row,
          column,
          length: name.length,
          type: kind,
          modifiers: isDeprecated ? ["deprecated"] : [],
        }));
      },
    };
  },
};
```

## Behavior

**One provider classifies an editor.** They are tried in descending `priority`, and the first that does not decline owns it; nobody else is asked. This is unlike the hub contracts that fan in, and the reason is the rendering: two token sets over the same rows would merge their classes onto one span.

Tokens are fetched when an editor is opened, when the buffer stops changing, when the grammar or file path changes, and — in remote viewport mode — when the visible buffer rows change. While the next answer is pending, the last classification follows buffer edits. A fresh answer replaces that classification; answers for text edited while a request was pending are discarded immediately.

### Edit tracking

The consumer owns the edit rules for semantic tokens. Its marker layer supplies a `trackRanges` callback to the editor's generic range-tracking hook; the core knows no token types or identifier rules. The same package-owned policy updates cached token records without allocating markers. Buffer `onDidApplyChanges` batches are processed in their reported order: each edit has its own coordinates, and intermediate edits remain present even when they cancel each other. Providers return coordinates for the current buffer contents and do not track existing rendered ranges themselves.

Same-line edits inside a token retain its classification and adjust its range. Identifier characters typed or pasted immediately at either boundary join the token, including Unicode characters, `_` and `$`; spaces, punctuation and newlines inserted beside it stay outside. A newline or multiline paste inside a token retains only the original prefix before the edit. Partial deletion trims the surviving range, and deleting the whole token removes it. This tracking preserves colors while typing, but the provider's next answer determines whether the changed text still has that classification.

Cached viewport rendering tracks the full classification through edits, so scrolling can decorate the current ranges while a refresh is pending. A package-owned index updates affected token records and shifts later ranges lazily, without copying or scanning the full classification for every keystroke. Viewport queries visit only the relevant part of the index. The index keeps one node per token, trading additional memory for bounded edit and viewport work. Its markers are rebuilt only when visible rows leave the previously decorated margin. Marker batches yield to the main thread when needed so a large answer cannot freeze the window.

### Provider scopes and settings

`grammarScopes` is **read through on every call, never snapshotted**. That is deliberate: a hub provider exposes it as a getter whose value changes as language server sessions come and go. A plain array is fine for a fixed set of grammars, but do not assume the registry cached it.

Rendering is gated by the scoped `semantic-tokens.enabled` setting — on by default, so a user can switch it off for one language and not for the rest. While it is off no provider is asked at all, so an expensive provider costs nothing where nobody wants it.

## Teardown

`consumeSemanticTokens` returns a `Disposable` that removes the provider from the registry and drops whatever it had rendered. Return it from your own consumer method or add it to your collection; nothing else is held on your behalf.

The `Disposable` returned by `onDidInvalidate` is disposed for you when the provider is removed.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
