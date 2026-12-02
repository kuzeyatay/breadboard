import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { pollRunEvents } from "../src/lib/poll-run-events.ts";
import { providerEventStream } from "../src/lib/provider-event-stream.ts";
import { subscriptionEventStream } from "../src/lib/subscription-event-stream.ts";

test("replaying a terminal subscription record during registration detaches the subscriber", async t => {
  const timer = t.mock.method(globalThis, "setInterval");
  const request = new AbortController();
  let released = 0;
  const stream = subscriptionEventStream(request.signal, ": heartbeat\n\n", 600, (send, end) => {
    send("ended"); end(); send("late");
    return () => { released++; };
  });
  assert.equal(await new Response(stream).text(), "ended");
  assert.equal(released, 1);
  assert.equal(timer.mock.callCount(), 0);
  assert.equal(getEventListeners(request.signal, "abort").length, 0);
});

test("repeatedly opening, ending and cancelling 1,000 subscriptions releases every timer and listener", async t => {
  const timer = t.mock.method(globalThis, "setInterval");
  const clear = t.mock.method(globalThis, "clearInterval");
  let active = 0;
  for (let batch = 0; batch < 20; batch++) {
    const connections = Array.from({ length: 50 }, () => {
      const request = new AbortController();
      let end;
      const reader = subscriptionEventStream(request.signal, ": ping\n\n", 1_000, (send, close) => {
        active++;
        end = close;
        send("open");
        return () => { active--; };
      }).getReader();
      return { request, reader, end };
    });
    assert.equal(active, connections.length);
    await Promise.all(connections.map(async ({ request, reader, end }, i) => {
      await reader.read();
      if (i % 3 === 0) request.abort();
      else if (i % 3 === 1) await reader.cancel();
      else end();
      assert.equal((await reader.read()).done, true);
      assert.equal(getEventListeners(request.signal, "abort").length, 0);
    }));
    assert.equal(active, 0);
  }
  assert.equal(timer.mock.callCount(), 1000);
  assert.equal(clear.mock.callCount(), 1000);
  assert.equal(await new Response(subscriptionEventStream(AbortSignal.abort(), "", 1000, assert.fail)).text(), "");
});

test("cancelling a polling reader clears its interval even if the request signal stays live", async t => {
  const clear = t.mock.method(globalThis, "clearInterval");
  const request = new AbortController();
  const reader = pollRunEvents(request.signal, 0, () => [], () => false).getReader();
  assert.equal(getEventListeners(request.signal, "abort").length, 1);
  await reader.cancel();
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(getEventListeners(request.signal, "abort").length, 0);
  request.abort();
  assert.equal(clear.mock.callCount(), 1);
});

test("completed runs deliver the last event and pre-aborted subscribers do no work", async () => {
  const request = new AbortController();
  const stream = pollRunEvents(request.signal, 7, cursor => {
    assert.equal(cursor, 7);
    return [{ sequenceNumber: 8, type: "done" }];
  }, () => true);
  assert.match(await new Response(stream).text(), /^id: 8\nevent: done\n/);
  assert.deepEqual(getEventListeners(request.signal, "abort"), []);
  request.abort();
  assert.equal(await new Response(pollRunEvents(request.signal, 8, assert.fail, assert.fail)).text(), "");
});

for (const disconnect of ["reader", "request"]) {
  test(`a ${disconnect} disconnect stops the provider and accepts a late completion`, async () => {
    const request = new AbortController(), upstream = new AbortController();
    const resumed = Promise.withResolvers(), finished = Promise.withResolvers();
    const stream = providerEventStream(request.signal, upstream, async send => {
      send("first");
      await resumed.promise;
      try { send("late"); } finally { finished.resolve(); }
    });
    const reader = stream.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "first");
    if (disconnect === "reader") await reader.cancel();
    else request.abort();
    assert.ok(upstream.signal.aborted);
    resumed.resolve();
    await finished.promise;
    assert.equal((await reader.read()).done, true);
    assert.deepEqual(getEventListeners(request.signal, "abort"), []);
  });
}

test("normal provider completion preserves every record and leaves the upstream successful", async () => {
  const request = new AbortController(), upstream = new AbortController();
  const stream = providerEventStream(request.signal, upstream, async send => { send("answer"); send("[DONE]"); });
  assert.equal(await new Response(stream).text(), "answer[DONE]");
  assert.equal(upstream.signal.aborted, false);
  assert.deepEqual(getEventListeners(request.signal, "abort"), []);
});
