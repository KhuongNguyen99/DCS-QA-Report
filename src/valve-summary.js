import { normalizePronetaStatus } from "./proneta-parser.js";
import { valveFieldError } from "./valve-edits.js";
import { getDeviceTestStatus } from "./test-device-results.js";
import { formatSourceTime } from "./test-chart.js";

// This is a display-only review band, not a pass/fail specification.
export const CURRENT_BAND = 0.20;
const near = (value, target) => Math.abs(value - target) <= CURRENT_BAND + 1e-9;
const tagOf = value => String(value || "").toUpperCase().replace(/\s/g, "").replace(/_/g, "-");
const missing = "-";
const time = ms => ms < 1000 ? "<1 s" : (ms / 1000) + " s";
const current = value => value.toFixed(2) + " mA";

export function isNotApplicable(value) {
  return normalizePronetaStatus(value) === "Not applicable";
}

export function applicableChannel({ symbolicName, status, rawStatus }) {
  return ![symbolicName, status, rawStatus].some(isNotApplicable);
}

export const isValve = device => /^V-\d/.test(tagOf(device.name));

export function isValvePositioner(device, series) {
  return series.kind === "analog" && series.unit?.trim().toLowerCase() === "ma"
    && tagOf(series.name) === tagOf(device.name) + "-POS";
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

export function valveRows(devices, chartsByDevice) {
  const rows = [];
  for (const device of devices) {
    const tag = tagOf(device.name);
    if (!isValve(device)) continue;
    const edits = device.valveReport || {};
    const operation = tag === "V-3501-Y" ? "Normally open" :
      tag === "V-3511" || tag === "V-3541" ? "Dual solenoid" : "Opens on FB rise";
    const normallyOpen = (edits.operation ?? operation) === "Normally open";
    const dual = (edits.operation ?? operation) === "Dual solenoid";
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
      const pattern = open ? /^open(?:ing)?(?: time| duration)?$/i : /^(?:close|closing)(?: time| duration)?$/i;
      const matches = measurements.filter(m => pattern.test(m.measurement.name.trim().replace(/[_\s-]+/g, " ")));
      const result = matches[0]?.result;
      if (matches.length !== 1 || result.status !== "resolved") {
        timing.push(label + (matches.length > 1 ? " time ambiguous." : matches.length ? " time unresolved." : " time missing."));
        return { duration: missing };
      }
      const { start, end } = result;
      const rise = dual || open !== normallyOpen;
      const expectedTag = tag + (dual ? "-" + label.toUpperCase() : "") + "-FB";
      if (start.deviceId !== device.id || tagOf(start.sourceGraphName) !== expectedTag ||
          start.sourceUnit?.toLowerCase() !== "v" || !(rise ? start.value > 0.25 : start.value < 0.2))
        timing.push(label + " feedback mismatch.");
      const valid = positions.length === 1 && end.deviceId === device.id && tagOf(end.sourceGraphName) === tag + "-POS" &&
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
      operation, closedMa: range.closedMa, openMa: range.openMa,
      travelNote: timing.join(" "), calibrationNote: calibration.join(" "),
    };
    // Notes may be replaced or cleared. Review highlighting stays tied to the checks.
    function cell(key, unit = "") {
      const value = (edits[key] ?? auto[key]).trim();
      if (!value) return unit || key === "positioner" ? missing : "";
      return value + unit + (Object.hasOwn(edits, key) ? " *" : "");
    }
    rows.push({
      device, auto, manual: Object.keys(edits).length > 0,
      timingFlag: timing.length > 0, calibrationFlag: calibration.length > 0,
      timing: [device.name, open.duration, close.duration, status, cell("travelNote")],
      calibration: [device.name, cell("positioner"), cell("operation"),
        cell("closedMa", " mA"), cell("openMa", " mA"), cell("calibrationNote")],
    });
  }
  return rows;
}
