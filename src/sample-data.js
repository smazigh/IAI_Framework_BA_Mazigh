// Made-up numbers, so that the app has something to show. They are not
// measurements and have nothing to do with the data used in the thesis.

const DAYS = 30; // November 2019
const RESOURCES = 4;

const round = x => Math.round(x * 100) / 100;

function output(resource, day, hour) {
  const cloud = 0.65 + 0.35 * Math.cos(day * 1.7);
  if (resource === 0) return round(Math.max(0, 42 * cloud * Math.sin(((hour - 7) / 10) * Math.PI)));
  if (resource === 1) return round(16 + 9 * Math.sin(day * 0.9 + hour / 5));
  if (resource === 2) return round(hour >= 17 && hour <= 21 ? 22 - 4 * Math.abs(hour - 19) : 3);
  return 12;
}

const hours = (resource, day) => Array.from({ length: 24 }, (_, hour) => output(resource, day, hour));
const ids = Array.from({ length: RESOURCES }, (_, i) => i);

/** One entry per day; month counts from 0, so 10 is November. */
export function samplePlan() {
  return {
    data: Array.from({ length: DAYS }, (_, i) => ({
      year: 2019,
      month: 10,
      day: i + 1,
      resourcePlan: ids.map(id => ({ resourceID: id, powerGeneration: hours(id, i + 1) }))
    }))
  };
}

/** One entry per resource with its total for every day of the plan. */
export function sampleResources() {
  return {
    data: ids.map(id => ({
      resourceID: id,
      dates: Array.from({ length: DAYS }, (_, i) => `${i + 1}/11`),
      powerGeneration: Array.from({ length: DAYS }, (_, i) => round(hours(id, i + 1).reduce((a, b) => a + b, 0)))
    }))
  };
}
