const { setImmediate: scheduleTurn } = require("node:timers");
const EMPTY_MODIFIERS = Object.freeze([]);
const INDEX_BATCH = 256;
const MAX_BATCHES_PER_TURN = 64;
const { applyTokenRanges, insertionForChange, insertText } = require("./token-range-tracking");

const sourceToken = Symbol("sourceToken");

function position(value) {
  return Array.isArray(value) ? { row: value[0], column: value[1] } : value;
}

function compare(token, point) {
  return token.row - point.row || token.column - point.column;
}

function size(node) {
  return node?.size || 0;
}

function updateSize(node) {
  node.size = 1 + size(node.left) + size(node.right);
  node.endRow = node.token.row;
  node.endColumn = node.token.column + node.token.length;
  for (const child of [node.left, node.right]) {
    if (
      child &&
      (child.endRow > node.endRow ||
        (child.endRow === node.endRow && child.endColumn > node.endColumn))
    ) {
      node.endRow = child.endRow;
      node.endColumn = child.endColumn;
    }
  }
  return node;
}

// A uniform offset is held on the subtree, rather than rewriting every token
// below an edit. Column offsets are applied only to the edit's ending row.
function shift(node, rows, columns = 0) {
  if (!node || (!rows && !columns)) return;
  node.token.row += rows;
  node.token.column += columns;
  node.endRow += rows;
  node.endColumn += columns;
  node.rows += rows;
  node.columns += columns;
}

function push(node) {
  if (!node.rows && !node.columns) return;
  shift(node.left, node.rows, node.columns);
  shift(node.right, node.rows, node.columns);
  node.rows = 0;
  node.columns = 0;
}

function visit(metrics) {
  if (metrics) metrics.visited++;
}

// Subtree sizes give us the two ranks bounding a viewport without
// enumerating long, densely classified rows just outside it.
function countBeforeRow(node, row) {
  let count = 0;
  while (node) {
    push(node);
    if (node.token.row < row) {
      count += 1 + size(node.left);
      node = node.right;
    } else node = node.left;
  }
  return count;
}

function rowAtIndex(node, index) {
  while (node) {
    push(node);
    const left = size(node.left);
    if (index === left) return node.token.row;
    if (index < left) node = node.left;
    else {
      index -= left + 1;
      node = node.right;
    }
  }
}

function split(node, point, metrics) {
  if (!node) return [null, null];
  visit(metrics);
  push(node);
  if (compare(node.token, point) < 0) {
    const [left, right] = split(node.right, point, metrics);
    node.right = left;
    return [updateSize(node), right];
  }
  const [left, right] = split(node.left, point, metrics);
  node.left = right;
  return [left, updateSize(node)];
}

function merge(left, right, metrics) {
  if (!left) return right;
  if (!right) return left;
  visit(metrics);
  if (left.priority < right.priority) {
    push(left);
    left.right = merge(left.right, right, metrics);
    return updateSize(left);
  }
  push(right);
  right.left = merge(left, right.left, metrics);
  return updateSize(right);
}

function removeEdge(node, side, metrics) {
  visit(metrics);
  push(node);
  if (!node[side]) {
    const rest = node[side === "left" ? "right" : "left"];
    node.left = null;
    node.right = null;
    updateSize(node);
    return [rest, node];
  }
  const [rest, edge] = removeEdge(node[side], side, metrics);
  node[side] = rest;
  return [updateSize(node), edge];
}

function collect(node, result, metrics) {
  if (!node) return;
  visit(metrics);
  push(node);
  collect(node.left, result, metrics);
  result.push(node);
  collect(node.right, result, metrics);
}

// Inserting within a row cannot remove or reorder tokens. Follow the two
// edges of the affected interval and shift complete subtrees between them.
function insertOnRow(node, at, insertion, changed, metrics, after = false) {
  if (!node) return;
  visit(metrics);
  if (after && node.endRow === at.row) {
    shift(node, 0, insertion.columns);
    return;
  }
  push(node);
  const { token } = node;
  const order = compare(token, at);
  if (order >= 0) insertOnRow(node.left, at, insertion, changed, metrics, after);
  if (token.row === at.row) {
    if (order > 0) token.column += insertion.columns;
    else if (token.column + token.length >= at.column) {
      // In-order traversal visits the owner of a shared end first.
      Object.assign(token, insertText(token, at, insertion, changed.length > 0));
      changed.push(token);
    }
  }
  if (token.row <= at.row) insertOnRow(node.right, at, insertion, changed, metrics, order >= 0);
  updateSize(node);
}

function collectRows(node, first, last, result, metrics) {
  if (!node) return;
  visit(metrics);
  push(node);
  const row = node.token.row;
  if (row >= first) collectRows(node.left, first, last, result, metrics);
  if (row >= first && row <= last) result.push(node.token);
  if (row <= last) collectRows(node.right, first, last, result, metrics);
}

function collectRange(node, start, end, result, metrics) {
  if (!node) return;
  visit(metrics);
  if (node.endRow < start.row || (node.endRow === start.row && node.endColumn <= start.column))
    return;
  push(node);
  collectRange(node.left, start, end, result, metrics);
  if (compare(node.token, end) >= 0) return;
  if (compare({ row: node.token.row, column: node.token.column + node.token.length }, start) > 0)
    result.push(node.token);
  collectRange(node.right, start, end, result, metrics);
}

// An out-of-order provider can return an whole document in one answer.
// Bound native sorts to small runs, then merge them stably so equal
// positions keep provider order even across a yield.
function* sortedCopy(tokens) {
  const width = 2048;
  let runs = [];
  for (let i = 0; i < tokens.length; i += width) {
    const run = tokens.slice(i, i + width).filter((item) => item?.length > 0);
    runs.push(run.sort(compare));
    yield;
  }
  while (runs.length > 1) {
    const next = [];
    for (let i = 0; i < runs.length; i += 2) {
      const left = runs[i],
        right = runs[i + 1];
      if (!right) {
        next.push(left);
        break;
      }
      const merged = new Array(left.length + right.length);
      let a = 0,
        b = 0;
      for (let j = 0; j < merged.length; j++) {
        merged[j] =
          b === right.length || (a < left.length && compare(left[a], right[b]) <= 0)
            ? left[a++]
            : right[b++];
        if ((j + 1) % width === 0) yield;
      }
      next.push(merged);
    }
    runs = next;
  }
  return runs[0];
}

function* orderedInput(tokens) {
  // LSP replies already arrive in order. Other providers may need a private
  // copy for sorting, and empty records need no position at all.
  let previous,
    visited = 0;
  for (const token of tokens) {
    if (++visited % INDEX_BATCH === 0) yield;
    if (!(token?.length > 0)) continue;
    if (previous && compare(previous, token) > 0) return yield* sortedCopy(tokens);
    previous = token;
  }
  return tokens;
}

async function inTurns(iterator, isCurrent) {
  let deadline = performance.now() + 3;
  let batches = 0;
  while (isCurrent()) {
    const step = iterator.next();
    if (step.done) return step.value;
    if (++batches === MAX_BATCHES_PER_TURN || performance.now() >= deadline) {
      await new Promise((resolve) => scheduleTurn(resolve));
      deadline = performance.now() + 3;
      batches = 0;
    }
  }
  return null;
}

function finish(iterator) {
  let step;
  do {
    step = iterator.next();
  } while (!step.done);
  return step.value;
}

function copyToken(token) {
  const record = { ...token, marker: null };
  if (token.modifiers)
    record.modifiers = token.modifiers.length ? token.modifiers.slice() : EMPTY_MODIFIERS;
  return record;
}

function sameClassification(a, b) {
  if (a.length !== b.length || a.type !== b.type) return false;
  const left = a.modifiers || EMPTY_MODIFIERS;
  const right = b.modifiers || EMPTY_MODIFIERS;
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

// The provider's full-document answer stays indexed even when only the viewport
// has native markers. Edits touch O(log N + affected) nodes; scrolling visits
// O(log N + visible) nodes. Stable token objects retain their marker metadata.
module.exports = class TokenStore {
  constructor(tokens = [], { measure = false, reuse = null } = {}) {
    this.root = null;
    this.measure = measure;
    this.lastEditMetrics = null;
    this.lastQueryMetrics = null;
    if (tokens.length !== 0) finish(this.populate(tokens, reuse));
  }

  // The live store continues to serve scrolling and edits until all subtrees
  // of this private replacement have their final bounds.
  static create(tokens, { reuse, isCurrent }) {
    const store = new TokenStore();
    return inTurns(store.populate(tokens, reuse), isCurrent);
  }

  *populate(tokens, reuse) {
    const iterator = reuse?.orderedTokens?.();
    let previous = iterator?.next().value;
    // Build the treap in linear time after sorting. Priorities use a fixed
    // pseudo-random sequence so correctness/performance fixtures reproduce.
    let seed = 0x6d2b79f5;
    const stack = [];
    let visited = 0;
    const ordered = yield* orderedInput(tokens);
    for (const incoming of ordered) {
      if (++visited % INDEX_BATCH === 0) yield;
      if (!(incoming?.length > 0)) continue;
      while (previous && compare(previous, incoming) < 0) {
        previous = iterator.next().value;
        if (++visited % INDEX_BATCH === 0) yield;
      }
      // Reuse the marker's owning record before allocating a replacement.
      let token;
      if (previous && compare(previous, incoming) === 0) {
        if (sameClassification(previous, incoming)) token = previous;
        previous = iterator.next().value;
      }
      token ??= copyToken(incoming);
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const node = {
        token,
        priority: seed >>> 0,
        left: null,
        right: null,
        size: 1,
        rows: 0,
        columns: 0,
        endRow: 0,
        endColumn: 0,
      };
      // Popping closes a subtree. Both children now have their final bounds,
      // so no recursive walk of the completed tree is needed.
      while (stack.length && stack[stack.length - 1].priority > node.priority)
        node.left = updateSize(stack.pop());
      if (stack.length) stack[stack.length - 1].right = node;
      else this.root = node;
      stack.push(node);
    }
    while (stack.length) updateSize(stack.pop());
    return this;
  }

  get length() {
    return size(this.root);
  }

  *orderedTokens() {
    const stack = [];
    let node = this.root;
    while (node || stack.length) {
      while (node) {
        push(node);
        stack.push(node);
        node = node.left;
      }
      node = stack.pop();
      yield node.token;
      node = node.right;
    }
  }

  matches(tokens) {
    return finish(this.compareTokens(tokens));
  }

  matchesAsync(tokens, isCurrent) {
    return inTurns(this.compareTokens(tokens), isCurrent);
  }

  *compareTokens(tokens) {
    // Compare against the edit-translated index without flattening it or
    // allocating replacement nodes. Unsorted answers simply use the rebuild
    // path, whose constructor retains the provider contract's sorting.
    const stack = [];
    let node = this.root,
      index = 0,
      visited = 0;
    while (node || stack.length) {
      while (node) {
        push(node);
        stack.push(node);
        node = node.left;
      }
      node = stack.pop();
      while (index < tokens.length && !(tokens[index]?.length > 0)) {
        if (++index % INDEX_BATCH === 0) yield;
      }
      const incoming = tokens[index++],
        current = node.token;
      if (
        !incoming ||
        incoming.row !== current.row ||
        incoming.column !== current.column ||
        !sameClassification(incoming, current)
      )
        return false;
      node = node.right;
      if (++visited % 128 === 0) yield;
    }
    while (index < tokens.length && !(tokens[index]?.length > 0)) {
      if (++index % INDEX_BATCH === 0) yield;
    }
    return index === tokens.length;
  }

  applyChange(change) {
    const metrics = this.measure ? { visited: 0, affected: 0 } : null;
    this.lastEditMetrics = metrics;
    const start = position(change.oldRange.start || change.oldRange[0]);
    const end = position(change.oldRange.end || change.oldRange[1]);
    const insertion = insertionForChange(change);
    const { rows, columns } = insertion;
    if (!compare(start, end) && !rows && !insertion.retireTouched) {
      const changed = [];
      if (columns) insertOnRow(this.root, start, insertion, changed, metrics);
      if (metrics) metrics.affected = changed.length;
      return { removed: [], changed };
    }

    let [before, after] = split(this.root, start, metrics);
    const local = [];
    // A token straddling the start (or ending exactly there) belongs to the
    // local replacement. No earlier token can overlap this single-line one.
    if (before) {
      const [rest, candidate] = removeEdge(before, "right", metrics);
      const token = candidate.token;
      if (token.row === start.row && token.column + token.length >= start.column) {
        before = rest;
        local.push(candidate);
      } else before = merge(rest, candidate, metrics);
    }
    const [covered, remaining] = split(after, end, metrics);
    after = remaining;
    collect(covered, local, metrics);
    // The token beginning at the deletion's end can land at the insertion
    // point. Include it to resolve shared-boundary ownership with the prefix.
    if (after) {
      const [rest, candidate] = removeEdge(after, "left", metrics);
      if (compare(candidate.token, end) === 0) {
        after = rest;
        local.push(candidate);
      } else after = merge(candidate, rest, metrics);
    }
    if (metrics) metrics.affected = local.length;

    const updated = applyTokenRanges(
      local.map(({ token }) => ({ ...token, [sourceToken]: token })),
      change,
      insertion,
    );
    const survivors = new Set();
    for (const token of updated) {
      const original = token[sourceToken];
      original.row = token.row;
      original.column = token.column;
      original.length = token.length;
      survivors.add(original);
    }
    const removed = [];
    const changed = [];
    let middle = null;
    for (const node of local) {
      node.left = null;
      node.right = null;
      updateSize(node);
      if (survivors.has(node.token)) {
        changed.push(node.token);
        middle = merge(middle, node, metrics);
      } else removed.push(node.token);
    }

    // All untouched tokens to the right share a row shift; only those on the
    // old ending row also need the column shift that joins/splits that line.
    const [endingRow, laterRows] = split(after, { row: end.row + 1, column: 0 }, metrics);
    const rowDelta = start.row + rows - end.row;
    const columnDelta = (rows ? columns : start.column + columns) - end.column;
    shift(endingRow, rowDelta, columnDelta);
    shift(laterRows, rowDelta);
    after = merge(endingRow, laterRows, metrics);
    this.root = merge(merge(before, middle, metrics), after, metrics);
    return { removed, changed };
  }

  // Keep whole rows and never cut the visible interval. A large row
  // outside the view may consume more than the entire prefetch budget.
  limitPadding([first, last], [start, end], perSide) {
    if (this.length <= perSide) return [start, end];
    if (start < first) {
      const before = countBeforeRow(this.root, first) - perSide - 1;
      if (before >= 0) start = Math.max(start, rowAtIndex(this.root, before) + 1);
    }
    if (end > last) {
      const after = countBeforeRow(this.root, last + 1) + perSide;
      if (after < this.length) end = Math.min(end, rowAtIndex(this.root, after) - 1);
    }
    return [start, end];
  }

  // A refresh can match a small viewport without walking every old
  // classification. Count first so a folded or dense interval cannot
  // turn this optimization into a synchronous scan of the document.
  reuseWindow([first, last], limit) {
    if (
      first > last ||
      countBeforeRow(this.root, last + 1) - countBeforeRow(this.root, first) > limit
    )
      return null;
    const records = this.tokensInRows(first, last);
    return { orderedTokens: () => records.values() };
  }

  tokensInRows(first, last) {
    const result = [];
    const metrics = this.measure ? { visited: 0 } : null;
    this.lastQueryMetrics = metrics;
    if (first <= last) collectRows(this.root, first, last, result, metrics);
    return result;
  }

  tokensInRange(start, end) {
    start = position(start);
    end = position(end);
    const result = [];
    const metrics = this.measure ? { visited: 0 } : null;
    this.lastQueryMetrics = metrics;
    if (compare(start, end) < 0) collectRange(this.root, start, end, result, metrics);
    return result;
  }

  values() {
    const nodes = [];
    collect(this.root, nodes);
    return nodes.map(({ token }) => token);
  }

  map(callback) {
    return this.values().map(callback);
  }

  [Symbol.iterator]() {
    return this.values()[Symbol.iterator]();
  }
};
