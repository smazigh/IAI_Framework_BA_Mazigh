import assert from "node:assert/strict";
import { test } from "node:test";
import { samplePlan, sampleResources } from "../../sample-data.js";
import energy from "./energydata.js";

/** Runs the store's formatting on a plan and returns what it commits. */
async function format(plan) {
  const result = {};
  energy.state.dataStructured = plan.data.map(day => ({ dayContent: day }));
  await energy.actions.formatDataR({ commit: (name, value) => (result[name] = value) });
  return result;
}
const flat = value => Array(24).fill(value);
const day = resourcePlan => ({ data: [{ year: 2019, month: 9, day: 1, resourcePlan }] });

test("every chart gives each resource its own value", async () => {
  const out = await format(day([
    { resourceID: 7, powerGeneration: flat(1) },
    { resourceID: 8, powerGeneration: flat(2) },
    { resourceID: 9, powerGeneration: flat(7) }
  ]));
  const [names, values] = out.setColDailyUsage[0];
  assert.deepEqual(Object.fromEntries(names.slice(1).map((n, i) => [n, values[i + 1]])), { "# 7": 10, "# 8": 20, "# 9": 70 });
  assert.deepEqual(Object.fromEntries(out.setGaugeUsageData[0].slice(1)), { "# 7": 10, "# 8": 20, "# 9": 70 });
  assert.deepEqual(out.setHourlyUsageData[0][0], ["Hour", "#7", "#8", "#9"]);
  assert.deepEqual(out.setHourlyUsageData[0][1].slice(1), [1, 2, 7]);
  assert.deepEqual(out.setPerHourUsageData[0][1].slice(1), [10, 20, 70]);
  assert.equal(out.setHourlyUsageData[0].length, 25);
});

test("the sample data has the documented format and is complete", async () => {
  const plan = samplePlan();
  const resources = sampleResources();
  assert.equal(plan.data.length, 30);
  assert.equal(resources.data.length, 4);
  for (const [i, d] of plan.data.entries()) {
    assert.deepEqual([d.year, d.month, d.day], [2019, 10, i + 1]);
    for (const r of d.resourcePlan) {
      assert.equal(r.powerGeneration.length, 24);
      assert.ok(r.powerGeneration.every(v => Number.isFinite(v) && v >= 0), `resource ${r.resourceID} on day ${d.day}`);
    }
  }
  resources.data.forEach((r, id) => {
    assert.equal(r.resourceID, id, "the app looks resources up by position");
    assert.equal(r.dates.length, 30);
    const total = plan.data[4].resourcePlan[id].powerGeneration.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(r.powerGeneration[4] - total) < 0.01, "the daily total belongs to the plan");
  });
  const out = await format(plan);
  for (const table of out.setPerHourUsageData) for (const row of table.slice(1)) {
    const sum = row.slice(1).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 100) <= 2, `shares of one hour add up to ${sum}`);
  }
});

test("without an address the store loads the sample data and says so", async () => {
  const commits = {};
  energy.state.apiData = samplePlan();
  await energy.actions.fetchApiData({ commit: (name, value) => (commits[name] = value) });
  assert.equal(energy.state.usesSampleData, true);
  assert.equal(commits.setStructuredData.length, 30);
  assert.equal(commits.setStructuredData[0].id.getMonth(), 10);
  assert.equal(commits.setResourceData.length, 4);
});
