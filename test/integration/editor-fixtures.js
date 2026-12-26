"use strict";

// Avoid a global clock when a fixture only needs to settle one real edit.
async function setTextAndWait(editor, text) {
  const settled = Promise.withResolvers();
  const subscription = editor.onDidStopChanging(settled.resolve);
  try {
    editor.setText(text);
    await settled.promise;
  } finally {
    subscription.dispose();
  }
}

// Pane activation can cancel an active-item timer left by the preceding
// test. Open editors on the real clock and restore it before closing them.
// Passing another clock's handle to Node's MockTimers damages its queue.
function startEditClock(t) {
  const timers = t.mock.timers;
  timers.enable({ apis: ["setTimeout", "Date"] });
  return (ms) => timers.tick(ms);
}

async function stopEditClock(t, tick) {
  try {
    // A retired marker build may still be awaiting its setTimeout(0) yield.
    // Let it observe cancellation before resetting the queue.
    if (tick) {
      tick(0);
      await Promise.resolve();
    }
  } finally {
    t.mock.timers.reset();
  }
}

module.exports = { setTextAndWait, startEditClock, stopEditClock };
