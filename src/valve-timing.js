import { formatTestValue } from "./test-chart.js";
import { valveTag } from "./valve-summary.js";

// Keep the full plotted range, with evenly spaced, readable electrical units.
// A boundary between graduations still gets a grid line but no extra label.
export function electricalTicks({ unit, domain: { min, max }, plot, yTicks }) {
  let step;
  if (/^mA$/i.test(unit) && min === 0 && max === 25) step = 5;
  else if (/^m?V$/i.test(unit) && min <= 0 && max > 0) {
    const target = (max - min) / 5;
    const scale = 10 ** Math.floor(Math.log10(target));
    step = [1, 2, 5, 10].map(n => n * scale).find(n => n >= target);
  }
  if (!step) return yTicks;
  const ticks = [];
  for (let i = Math.ceil(min / step); i <= Math.floor(max / step); i++) {
    const value = i * step;
    const y = plot.top + (max - value) / (max - min) * plot.height;
    ticks.push({ y, label: formatTestValue(value) });
  }
  for (const edge of [plot.top, plot.top + plot.height])
    if (!ticks.some(tick => Math.abs(tick.y - edge) < 0.5)) ticks.push({ y: edge });
  return ticks;
}

// Resolve the individual signals from the original valve tags, even when
// the inspector has renamed or rearranged graphs in the browser.
export function valveTracks(charts) {
  const valve = valveTag(charts[0]?.deviceName);
  if (!/^V-\d/.test(valve)) return [];
  const signals = new Map();
  for (const chart of charts) {
    for (const signal of [chart.series.name, chart.symbolicName, chart.name].map(valveTag)) {
      if (signal !== valve && !signal.startsWith(valve + "-")) continue;
      const role = signal === valve ? "CMD" : signal.slice(valve.length + 1);
      if (!/^(?:CMD|FB|POS|(?:CLOSE|OPEN)(?:-FB)?)$/.test(role)) continue;
      if (!signals.has(role)) signals.set(role, chart);
      break;
    }
  }
  const dual = ["CLOSE", "OPEN"].every(side => signals.has(side) || signals.has(side + "-FB"));
  if (!dual && !(signals.has("FB") && signals.has("POS"))) return [];
  const order = dual ? ["CLOSE", "CLOSE-FB", "OPEN", "OPEN-FB", "POS"] : ["CMD", "FB", "POS"];
  return order.filter(role => signals.has(role)).map(role => {
    const chart = signals.get(role);
    const raw = chart.series.name;
    const sameTag = valveTag(chart.name) === valveTag(raw);
    const title = sameTag ? chart.name.replace(/[\s\u200b]/g, "") : chart.name;
    return { role, chart, title, source: sameTag ? null : raw };
  });
}

// Match the resolved start to a visible feedback point by identity. This
// respects falling edges, selected points, exclusions and bounded triggers.
// Never move an off-screen trigger to the edge of a cropped diagram.
export function feedbackTriggers(tracks) {
  const triggers = new Map();
  const matches = (track, ref) => track.chart.deviceId === ref.deviceId && track.chart.graphKey === ref.graphKey;
  for (const { role, measurements } of tracks) {
    for (const { result } of measurements) {
      const { start, end } = result;
      if (result.status !== "resolved") continue;
      if (role !== "POS" && !tracks.some(track => track.role === "POS" && matches(track, end))) continue;
      const source = tracks.find(track => track.role.endsWith("FB") && matches(track, start));
      const point = source?.geometry.points.find(p => p.pointIndex === start.pointIndex && p.timeMs === start.timeMs);
      if (!point) continue;
      if (!triggers.has(point.x)) triggers.set(point.x, new Set());
      triggers.get(point.x).add(source.top + point.y);
    }
  }
  return triggers;
}
