import { formatTestValue, isEventExcluded } from "./test-chart.js";
import { feedbackAtTarget, valveTag } from "./valve-summary.js";

export const ALIGNMENT_LABEL = "Command edge shown 1 s later to match feedback";

// Only the timing diagram uses these coordinates. Original events, graph
// keys, calculation endpoints and the detailed charts keep the source clock.
function commandPlot(command, feedback) {
  if (command.kind !== "digital" || !feedback) return command;
  const unit = feedback.unit?.trim().toLowerCase();
  if (feedback.kind !== "digital" && unit !== "v" && unit !== "mv") return command;
  const second = 1000;
  const subsecond = p => Number.isFinite(p.timeMs) && p.timeMs % second !== 0;
  if (command.points.some(subsecond) || feedback.points.some(subsecond)) return command;

  // Use electrical polarity even for normally open valves. Several voltage
  // samples may share a second, so identify crossings, not just nonzero values.
  const edges = new Map();
  const scale = feedback.kind !== "digital" && unit === "mv" ? 1000 : 1;
  for (const [index, point] of feedback.points.entries()) {
    if (isEventExcluded(feedback, index) || point.valid === false || point.previousValid === false
      || !Number.isFinite(point.timeMs) || !Number.isFinite(point.value) || !Number.isFinite(point.previousValue)) continue;
    if (feedback.kind === "digital" && (![0, 1].includes(point.value) || point.previousValue !== 1 - point.value)) continue;
    const from = point.previousValue / scale, to = point.value / scale;
    const high = to > from;
    if (feedbackAtTarget(from, high) || !feedbackAtTarget(to, high)) continue;
    const { timeMs } = point;
    edges.set(timeMs, edges.has(timeMs) ? null : Number(high));
  }
  if (!edges.size) return command;
  const points = command.points.map((point, i, all) => {
    const { timeMs, value } = point;
    const target = timeMs + second;
    if (!Number.isFinite(timeMs) || isEventExcluded(command, i) || point.valid === false || point.previousValid === false
      || (value !== 0 && value !== 1) || point.previousValue !== 1 - value
      || edges.has(timeMs) || edges.get(target) !== value) return point;
    // Do not merge distinct commands, reorder events or erase a short pulse.
    if (all[i - 1]?.timeMs === timeMs || all[i + 1]?.timeMs <= target) return point;
    return { ...point, loggedTimeMs: timeMs, timeMs: target };
  });
  return { ...command, points };
}

// Build markers from the visible geometry, so zoomed views show only the
// adjustments that actually appear on that page.
export function alignedCommandEdges(rows) {
  return rows.flatMap(row => row.geometry.points.filter(p => p.loggedTimeMs !== undefined)
    .map(p => ({ x: p.x, y: row.top + p.y, loggedTimeMs: p.loggedTimeMs, timeMs: p.timeMs })));
}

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
  const ambiguous = new Set();
  for (const chart of charts) {
    for (const signal of [chart.series.name, chart.symbolicName, chart.name].map(valveTag)) {
      if (signal !== valve && !signal.startsWith(valve + "-")) continue;
      const role = signal === valve ? "CMD" : signal.slice(valve.length + 1);
      if (!/^(?:CMD|FB|POS|(?:CLOSE|OPEN)(?:-FB)?)$/.test(role)) continue;
      if (signals.has(role)) ambiguous.add(role);
      else signals.set(role, chart);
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
    const partner = role === "CMD" ? "FB" : role + "-FB";
    const feedback = signals.get(partner);
    const plotSeries = feedback && !ambiguous.has(role) && !ambiguous.has(partner)
      ? commandPlot(chart.series, feedback.series) : chart.series;
    return { role, chart, plotSeries, title, source: sameTag ? null : raw };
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
