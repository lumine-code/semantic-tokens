const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { updateTokenRanges } = require("../../lib/token-range-tracking");

const token = (row = 0, column = 4, length = 4, type = "enum") => ({
  row,
  column,
  length,
  type,
  modifiers: ["readonly"],
});

const edit = (tokens, oldRange, newText) => updateTokenRanges(tokens, { oldRange, newText });
const insert = (tokens, at, text) => edit(tokens, [at, at], text);

describe("optimistic token range tracking", () => {
  for (const text of [" ", "\t", ".", ",", "\n", "\r\n"]) {
    it(`keeps ${JSON.stringify(text)} outside a token's end`, () => {
      assert.deepEqual(insert([token()], [0, 8], text), [token()]);
    });

    it(`keeps ${JSON.stringify(text)} outside a token's start`, () => {
      const multiline = text.includes("\n");
      assert.deepEqual(insert([token()], [0, 4], text), [
        token(multiline ? 1 : 0, multiline ? 0 : 4 + text.length),
      ]);
    });
  }

  for (const text of ["x", "_", "$", "9", "ż", "β", "中文", "e\u0301", "𐐀", "extra_123"]) {
    it(`extends a token's end with ${JSON.stringify(text)}`, () => {
      assert.deepEqual(insert([token()], [0, 8], text), [token(0, 4, 4 + text.length)]);
    });

    it(`extends a token's start with ${JSON.stringify(text)}`, () => {
      assert.deepEqual(insert([token()], [0, 4], text), [token(0, 4, 4 + text.length)]);
    });
  }

  it("absorbs only the adjacent identifier prefix pasted at the end", () => {
    assert.deepEqual(insert([token()], [0, 8], "_extra other"), [token(0, 4, 10)]);
  });

  it("absorbs only the adjacent identifier suffix pasted at the start", () => {
    assert.deepEqual(insert([token()], [0, 4], "other _extra"), [token(0, 10, 10)]);
  });

  it("keeps pasted identifiers across a separator outside a token", () => {
    assert.deepEqual(insert([token()], [0, 8], " other"), [token()]);
    assert.deepEqual(insert([token()], [0, 4], "other "), [token(0, 10)]);
  });

  it("absorbs identifier fragments at multiline paste boundaries", () => {
    assert.deepEqual(insert([token()], [0, 8], "first\nlast"), [token(0, 4, 9)]);
    assert.deepEqual(insert([token()], [0, 4], "first\nlast"), [token(1, 0, 8)]);
  });

  it("keeps the classification while inserting letters inside a token", () => {
    assert.deepEqual(insert([token()], [0, 6], "extra"), [token(0, 4, 9)]);
  });

  it("keeps the classification while inserting spaces or punctuation inside a token", () => {
    assert.deepEqual(insert([token()], [0, 6], " . "), [token(0, 4, 7)]);
  });

  it("truncates an internally split token to its original prefix", () => {
    assert.deepEqual(insert([token()], [0, 6], "\n"), [token(0, 4, 2)]);
    assert.deepEqual(insert([token()], [0, 6], "first\nlast"), [token(0, 4, 2)]);
    assert.deepEqual(insert([token()], [0, 6], "first\r\nlast\r\n"), [token(0, 4, 2)]);
  });

  it("moves tokens after a same-line insertion", () => {
    assert.deepEqual(insert([token(), token(0, 10), token(1, 3)], [0, 1], "foo "), [
      token(0, 8),
      token(0, 14),
      token(1, 3),
    ]);
  });

  it("moves tokens after a multiline insertion by its UTF-16 extent", () => {
    assert.deepEqual(insert([token(), token(0, 10), token(2, 3)], [0, 1], "foo\n𐐀\nlast"), [
      token(2, 7),
      token(2, 13),
      token(4, 3),
    ]);
  });

  it("gives an insertion at adjacent token boundaries to the ending token", () => {
    assert.deepEqual(insert([token(), token(0, 8, 3, "variable")], [0, 8], "_ż"), [
      token(0, 4, 6),
      token(0, 10, 3, "variable"),
    ]);
  });

  it("does not give the starting token a suffix when another token ends there", () => {
    assert.deepEqual(insert([token(), token(0, 8, 3, "variable")], [0, 8], " foo"), [
      token(),
      token(0, 12, 3, "variable"),
    ]);
  });

  it("keeps adjacent classifications separate across a newline insertion", () => {
    assert.deepEqual(insert([token(), token(0, 8, 3, "variable")], [0, 8], "x\ny"), [
      token(0, 4, 5),
      token(1, 1, 3, "variable"),
    ]);
  });

  it("shortens a token when deleting from inside it", () => {
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 5],
          [0, 7],
        ],
        "",
      ),
      [token(0, 4, 2)],
    );
  });

  it("retains the prefix when a deletion crosses its end", () => {
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 6],
          [0, 10],
        ],
        "",
      ),
      [token(0, 4, 2)],
    );
  });

  it("retains and moves the suffix when a deletion crosses its start", () => {
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 2],
          [0, 6],
        ],
        "",
      ),
      [token(0, 2, 2)],
    );
  });

  it("removes tokens covered by a deletion", () => {
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 4],
          [0, 8],
        ],
        "",
      ),
      [],
    );
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 2],
          [0, 10],
        ],
        "",
      ),
      [],
    );
  });

  it("does not restore the classification of a fully replaced token", () => {
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 4],
          [0, 8],
        ],
        "other",
      ),
      [],
    );
  });

  it("moves later tokens after a same-line deletion", () => {
    assert.deepEqual(
      edit(
        [token(), token(0, 10), token(1, 3)],
        [
          [0, 1],
          [0, 3],
        ],
        "",
      ),
      [token(0, 2), token(0, 8), token(1, 3)],
    );
  });

  it("preserves both surviving fragments around a multiline deletion", () => {
    const tokens = [token(0, 1, 2), token(1, 2, 6), token(2, 1, 3), token(3, 3, 6), token(4, 5)];
    assert.deepEqual(
      edit(
        tokens,
        [
          [1, 4],
          [3, 6],
        ],
        "",
      ),
      [token(0, 1, 2), token(1, 2, 2), token(1, 4, 3), token(2, 5)],
    );
  });

  it("moves a partial token suffix onto an earlier line", () => {
    assert.deepEqual(
      edit(
        [token(3, 2, 6)],
        [
          [1, 5],
          [3, 4],
        ],
        "",
      ),
      [token(1, 5, 4)],
    );
  });

  it("joins rows without overlapping tokens on either side of the removed newline", () => {
    assert.deepEqual(
      edit(
        [token(0, 2, 3), token(1, 0, 4)],
        [
          [0, 5],
          [1, 0],
        ],
        "",
      ),
      [token(0, 2, 3), token(0, 5, 4)],
    );
  });

  it("applies replacement deletion before insertion", () => {
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 5],
          [0, 7],
        ],
        "new",
      ),
      [token(0, 4, 5)],
    );
    assert.deepEqual(
      edit(
        [token()],
        [
          [0, 5],
          [0, 7],
        ],
        "new\nline",
      ),
      [token(0, 4, 1)],
    );
  });

  it("uses old coordinates for edits whose transaction newRange has moved", () => {
    const changed = updateTokenRanges([token(2)], {
      oldRange: [
        [2, 6],
        [2, 6],
      ],
      newRange: [
        [3, 6],
        [3, 7],
      ],
      newText: "x",
    });
    assert.deepEqual(changed, [token(2, 4, 5)]);
    assert.deepEqual(insert(changed, [0, 0], "\n"), [token(3, 4, 5)]);
  });

  it("supports Point and Range-shaped change objects", () => {
    assert.deepEqual(
      updateTokenRanges([token()], {
        oldRange: { start: { row: 0, column: 6 }, end: { row: 0, column: 6 } },
        newRange: { start: { row: 0, column: 6 }, end: { row: 0, column: 7 } },
        newText: "x",
      }),
      [token(0, 4, 5)],
    );
  });

  it("keeps an empty edit unchanged", () => {
    const tokens = [token()];
    assert.equal(insert(tokens, [0, 6], ""), tokens);
  });

  it("does not mutate tokens and preserves their renderer metadata", () => {
    const marker = {};
    const original = { ...token(), marker };
    const originalSnapshot = { ...original };
    const changed = insert([original], [0, 6], "x");
    assert.deepEqual(original, originalSnapshot);
    assert.notEqual(changed[0], original);
    assert.equal(changed[0].marker, marker);
    assert.equal(changed[0].modifiers, original.modifiers);
  });
});
