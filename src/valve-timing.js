import { formatTestValue, hasSubsecondTimestamps, isEventExcluded } from "./test-chart.js";
import { feedbackAtTarget, valveStroke, valveTag } from "./valve-summary.js";
import { defaultValveOperation, valveOperation } from "./valve-edits.js";

// A log may contain several voltage samples in one second. Only count
// transitions across the feedback threshold, in the recorded direction.
function feedbackEdge(series, point) {
  const { value, previousValue } = point;
  if (point.valid === false || point.previousValid === false || !Number.isFinite(point.timeMs)
    || !Number.isFinite(value) || !Number.isFinite(previousValue)) return;
  if (series.kind === "digital") {
    if ((value === 0 || value === 1) && previousValue === 1 - value) return value;
    return;
  }
  const unit = series.unit?.trim().toLowerCase();
  if (unit !== "v" && unit !== "mv") return;
  const scale = unit === "mv" ? 1000 : 1;
  const high = value > previousValue;
  if (!feedbackAtTarget(previousValue / scale, high) && feedbackAtTarget(value / scale, high)) return Number(high);
}

// Only the timing diagram uses these coordinates. Original events, graph
// keys, calculation endpoints and the detailed charts keep the source clock.
function commandPlot(command, feedback) {
  if (command.kind !== "digital" || !feedback) return command;
  const second = 1000;
  if (hasSubsecondTimestamps(command) || hasSubsecondTimestamps(feedback)) return command;

  const edges = new Map();
  for (const [index, point] of feedback.points.entries()) {
    if (isEventExcluded(feedback, index)) continue;
    const edge = feedbackEdge(feedback, point);
    if (edge === undefined) continue;
    const { timeMs } = point;
    edges.set(timeMs, edges.has(timeMs) ? null : edge);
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
export function valveTracks(charts, operation) {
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
  const selected = valveOperation(operation) ?? defaultValveOperation(valve);
  const strokeEdges = dual ? { "OPEN-FB": { OPEN: 1 }, "CLOSE-FB": { CLOSE: 1 } }
    : selected.dual ? {} : { FB: selected.normallyOpen ? { OPEN: 0, CLOSE: 1 } : { OPEN: 1, CLOSE: 0 } };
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
    const edges = ambiguous.has(role) ? undefined : strokeEdges[role];
    return { role, chart, plotSeries, title, source: sameTag ? null : raw, edges };
  });
}

// A manual time has no point identity. Show a guide only when a single
// visible transition on the corresponding feedback matches that exact time.
function manualTrigger(tracks, name, timeMs) {
  const stroke = valveStroke(name);
  const source = tracks.find(track => track.edges?.[stroke] !== undefined);
  if (!source) return;
  const candidates = source.geometry.points.filter(p =>
    p.timeMs === timeMs && feedbackEdge(source.chart.series, p) !== undefined);
  if (candidates.length === 1 && feedbackEdge(source.chart.series, candidates[0]) === source.edges[stroke])
    return { source, point: candidates[0] };
}

export function feedbackTriggers(tracks) {
  const triggers = new Map();
  const matches = (track, ref) => track.chart.deviceId === ref.deviceId && track.chart.graphKey === ref.graphKey;
  for (const { role, measurements } of tracks) {
    for (const { measurement, result } of measurements) {
      const { start, end } = result;
      if (result.status !== "resolved") continue;
      const endsOnPositioner = tracks.some(track => track.role === "POS" && matches(track, end));
      if (role !== "POS" && !endsOnPositioner) continue;
      const manual = start.kind === "time" && endsOnPositioner
        ? manualTrigger(tracks, measurement.name, start.timeMs) : null;
      const source = manual?.source ?? tracks.find(track => track.role.endsWith("FB") && matches(track, start));
      const point = manual?.point ?? source?.geometry.points.find(p => p.pointIndex === start.pointIndex && p.timeMs === start.timeMs);
      if (!point) continue;
      if (!triggers.has(point.x)) triggers.set(point.x, new Set());
      triggers.get(point.x).add(source.top + point.y);
    }
  }
  return triggers;
}
