import { normalizePronetaStatus } from "./proneta-parser.js";
import { defaultValveOperation, valveFieldError, valveOperation } from "./valve-edits.js";
import { getDeviceTestStatus } from "./test-device-results.js";
import { formatSourceTime } from "./test-chart.js";

// This is a display-only review band, not a pass/fail specification.
export const CURRENT_BAND = 0.20;
export const feedbackAtTarget = (volts, high) => high ? volts > 0.25 : volts < 0.2;
const near = (value, target) => Math.abs(value - target) <= CURRENT_BAND + 1e-9;
// The parser groups tags without spaces. Apply the same convention to
// imported channel names when matching charts and calculation endpoints.
export const valveTag = value => String(value || "").toUpperCase().replace(/[\s\u200b]/g, "").replace(/[_‐‑–−]/g, "-");
const missing = "-";
const time = ms => ms < 1000 ? "<1 s" : (ms / 1000) + " s";
const current = value => value.toFixed(2) + " mA";

export function isNotApplicable(value) {
  return normalizePronetaStatus(value) === "Not applicable";
}

export function applicableChannel({ symbolicName, status, rawStatus }) {
  return ![symbolicName, status, rawStatus].some(isNotApplicable);
}

export const isValve = device => /^V-\d/.test(valveTag(device.name));

export function isValvePositioner(device, series) {
  return series.kind === "analog" && series.unit?.trim().toLowerCase() === "ma"
    && valveTag(series.name) === valveTag(device.name) + "-POS";
}

function calibrationRange(positions, notes) {
  const empty = { closedMa: "", openMa: "" };
  if (positions.length !== 1) {
    notes.push(positions.length ? "Multiple positioner charts." : "Positioner chart missing.");
    return empty;
  }
  const points = positions[0].observations;
  if (!points.length) {
    notes.push("No valid current readings in range.");
    return empty;
  }
  let min = Infinity, max = -Infinity;
  for (const { value } of points) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return { closedMa: min.toFixed(2), openMa: max.toFixed(2), min, max };
}

export function valveStroke(name) {
  const normalized = name.trim().replace(/[_\s-]+/g, " ");
  if (/^open(?:ing)?(?: time| duration)?$/i.test(normalized)) return "OPEN";
  if (/^(?:close|closing)(?: time| duration)?$/i.test(normalized)) return "CLOSE";
  return null;
}

export function valveRows(devices, chartsByDevice) {
  const rows = [];
  for (const device of devices) {
    const tag = valveTag(device.name);
    if (!isValve(device)) continue;
    const edits = device.valveReport || {};
    const operation = defaultValveOperation(tag);
    const selected = valveOperation(edits.operation) ?? operation;
    const charts = chartsByDevice.get(device) || [];
    const measurements = charts.flatMap(c => c.measurements);
    const positions = charts.filter(c => isValvePositioner(device, c.series));
    const timing = [], calibration = [];
    const range = calibrationRange(positions, calibration);
    for (const [key, original, target, label] of [
      ["closedMa", range.min, 4, "Closed"], ["openMa", range.max, 20, "Open"],
    ]) {
      const changed = Object.hasOwn(edits, key);
      if (changed && valveFieldError(key, edits[key])) continue;
      const reading = changed ? Number(edits[key]) : original;
      if (reading !== undefined && !near(reading, target)) calibration.push(label + " current outside band.");
    }
    const status = getDeviceTestStatus(device);
    if (status !== "Passed") timing.push(status === "Failed" ? "Device failed." : "Test result pending.");
    function stroke(open) {
      const label = open ? "Open" : "Close";
      const matches = measurements.filter(m => valveStroke(m.measurement.name) === label.toUpperCase());
      const result = matches[0]?.result;
      if (matches.length !== 1 || result.status !== "resolved") {
        timing.push(label + (matches.length > 1 ? " time ambiguous." : matches.length ? " time unresolved." : " time missing."));
        return { duration: missing };
      }
      const { start, end } = result;
      const rise = selected.dual || open !== selected.normallyOpen;
      const expectedTag = tag + (selected.dual ? "-" + label.toUpperCase() : "") + "-FB";
      if (start.deviceId !== device.id || valveTag(start.sourceGraphName) !== expectedTag ||
          start.sourceUnit?.toLowerCase() !== "v" || !feedbackAtTarget(start.value, rise))
        timing.push(label + " feedback mismatch.");
      const valid = positions.length === 1 && end.deviceId === device.id && valveTag(end.sourceGraphName) === tag + "-POS" &&
        end.sourceUnit?.toLowerCase() === "ma" && Number.isFinite(end.value);
      if (!valid) timing.push(label + " positioner endpoint missing.");
      else if (!near(end.value, open ? 20 : 4)) timing.push(label + " endpoint outside band.");
      return { duration: time(result.durationMs), endMs: valid ? end.timeMs : null, open };
    }
    const open = stroke(true), close = stroke(false);
    // Flag an opposite state after the last timed stroke, independently of the extrema.
    if (positions.length === 1 && open.endMs != null && close.endMs != null) {
      const last = open.endMs > close.endMs ? open : close;
      const later = positions[0].observations.find(p => p.timeMs > last.endMs && near(p.value, last.open ? 4 : 20));
      if (later) calibration.push("Later reading: " + current(later.value) + " at " + formatSourceTime(later.timeMs) + ".");
    }
    const auto = {
      positioner: positions.length === 1 ? positions[0].series.name : "",
      operation: operation.label, closedMa: range.closedMa, openMa: range.openMa,
      travelNote: timing.join(" "), calibrationNote: calibration.join(" "),
    };
    const values = { ...auto, ...edits, operation: selected.label };
    // The app's Review label follows the checks even when notes are edited or cleared.
    function cell(key, unit = "") {
      const value = values[key].trim();
      if (!value) return unit || key === "positioner" ? missing : "";
      return value + unit + (Object.hasOwn(edits, key) ? " *" : "");
    }
    const calibrationNote = cell("calibrationNote");
    const travelNote = cell("travelNote");
    const notes = [
      calibrationNote && "Calibration — " + calibrationNote,
      travelNote && "Travel — " + travelNote,
    ].filter(Boolean).join("\n");
    rows.push({
      device, auto, values, manual: Object.keys(edits).length > 0,
      review: timing.length > 0 || calibration.length > 0,
      opening: open.duration, closing: close.duration, status,
      cells: [device.name, cell("positioner"), cell("operation"), cell("closedMa", " mA"),
        cell("openMa", " mA"), open.duration, close.duration, status, notes],
    });
  }
  return rows;
}
