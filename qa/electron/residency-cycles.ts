import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright";
import { focusComposer, keepLoaded, present, releaseFixtureFocus, usable, type Visit } from "./residency";

export type Cycle = {
  opened: number;
  protected: number;
  revisits: number;
  returnClicks: number[];
  switches: number[];
  firstClicks: number[];
  closed: number;
  released: number;
};

// Keep the original controller and the same 25 generated destinations for
// all cycles. This is a closure and retention diagnostic only. It never
// counts closing tabs as a reduction for the 26-tab workload.
export async function repeatTabCycles(app: ElectronApplication, page: Page, initial: Visit[],
  cycles: Cycle[], sample: (phase: string, start?: number) => Promise<number>,
  verify: () => Promise<void>, save: () => void) {
  const controller = initial[0]!;
  assert(initial.length === 26 && controller.role === "garden" && !controller.kept);
  const closed = new Set<number>();
  const ms = (start: number) => Math.round((performance.now() - start) * 10) / 10;
  const settle = async (name: string) => {
    const start = await sample(name + "-start");
    await wait(60000);
    await sample(name, start);
  };
  for (let cycle = 0; cycle < 5; cycle++) {
    const row: Cycle = {
      opened: 0, protected: 0, revisits: 0, returnClicks: [], switches: [], firstClicks: [], closed: 0, released: 0,
    };
    cycles.push(row);
    const tabs = [controller];
    for (const dest of initial.slice(1)) {
      let tab = dest;
      if (cycle) {
        const { role, url, kept } = dest;
        const { id } = await present(page, { type: role === "site" ? "browser" : "open", url }, tabs.length + 1);
        tab = { role, url, kept, id, document: await usable(app, dest) };
        if (kept) await keepLoaded(app, page, id);
      }
      assert(!closed.has(tab.document.contents) &&
        !tabs.some(other => other.id === tab.id || other.document.contents === tab.document.contents),
        "Cycle opened an existing document");
      tabs.push(tab);
      row.opened++;
      if (tab.kept) row.protected++;
    }
    await present(page, { type: "activate", id: controller.id }, tabs.length);
    assert.deepEqual(await usable(app, controller), controller.document);
    for (const tab of tabs.slice(1)) {
      if (!tab.kept && tab.role !== "terminal") {
        assert(!(await releaseFixtureFocus(app, page, tab)).after.captured);
      }
    }
    await sample("cycle-loaded");
    for (const tab of [...tabs.slice(1), controller]) {
      const start = performance.now();
      await present(page, { type: "activate", id: tab.id }, tabs.length);
      assert.deepEqual(await usable(app, tab), tab.document, "Document replaced during a cycle");
      if (tab.role === "garden") {
        assert(await focusComposer(app, tab), "Return missed the Garden composer");
        row.returnClicks.push(ms(start));
      }
      row.revisits++;
    }
    for (let i = 0; i < 50; i++) {
      const tab = tabs[1 + i % 2]!;
      const start = performance.now();
      const result = await present(page, { type: "activate", id: tab.id }, tabs.length);
      assert(await focusComposer(app, tab), "Switch missed the Garden composer");
      row.switches.push(result.ms);
      row.firstClicks.push(ms(start));
      await wait(125);
    }
    await present(page, { type: "activate", id: controller.id }, tabs.length);
    await settle("cycle-open");
    await verify();
    for (const tab of tabs.slice(1)) {
      const active = await present(page, { type: "close", id: tab.id }, tabs.length - row.closed - 1);
      assert.equal(active.id, controller.id);
      closed.add(tab.document.contents);
      row.closed++;
    }
    await settle("cycle-closed");
    const stillOpen = await app.evaluate(({ webContents }, ids) =>
      ids.filter(id => {
        const guest = webContents.fromId(id);
        return guest && !guest.isDestroyed();
      }).length, [...closed]);
    assert.equal(stillOpen, 0, "Closed fixture documents are still alive");
    row.released = closed.size;
    assert.deepEqual(await usable(app, controller), controller.document);
    await verify();
    save();
  }
}
