import { getDeviceTestStatus } from "./test-device-results.js";
import { isEventExcluded } from "./test-chart.js";

// This is a display-only review band, not a pass/fail specification.
export const CURRENT_BAND = 0.20;
const near = (value, target) => Math.abs(value - target) <= CURRENT_BAND + 1e-9;
const tagOf = value => String(value || "").toUpperCase().replace(/\s/g, "").replace(/_/g, "-");
const missing = "-";
const time = ms => ms < 1000 ? "<1 s" : (ms / 1000) + " s";
const current = value => value.toFixed(2) + " mA";

export function valveRows(devices, chartsByDevice) {
  const rows = [];
  for (const device of devices) {
    const tag = tagOf(device.name);
    if (!/^V-\d/.test(tag)) continue;
    const normallyOpen = tag === "V-3501-Y";
    const dual = tag === "V-3511" || tag === "V-3541";
    const charts = chartsByDevice.get(device) || [];
    const measurements = charts.flatMap(c => c.measurements);
    const positions = charts.filter(c => tagOf(c.series.name) === tag + "-POS" && c.series.unit?.toLowerCase() === "ma");
    const timing = [], calibration = [];
    const status = getDeviceTestStatus(device);
    if (status !== "Passed") timing.push(status === "Failed" ? "Device failed." : "Test result pending.");
    function stroke(open) {
      const label = open ? "Open" : "Close";
      const pattern = open ? /^open(?:ing)?(?: time| duration)?$/i : /^(?:close|closing)(?: time| duration)?$/i;
      const matches = measurements.filter(m => pattern.test(m.measurement.name.trim().replace(/[_\s-]+/g, " ")));
      const result = matches[0]?.result;
      if (matches.length !== 1 || result.status !== "resolved") {
        timing.push(label + (matches.length > 1 ? " time ambiguous." : matches.length ? " time unresolved." : " time missing."));
        calibration.push(label + " current unavailable.");
        return { duration: missing, reading: missing };
      }
      const { start, end } = result;
      const rise = dual || open !== normallyOpen;
      const expectedTag = tag + (dual ? "-" + label.toUpperCase() : "") + "-FB";
      if (start.deviceId !== device.id || tagOf(start.sourceGraphName) !== expectedTag ||
          start.sourceUnit?.toLowerCase() !== "v" || !(rise ? start.value > 0.25 : start.value < 0.2))
        timing.push(label + " feedback mismatch.");
      const valid = positions.length === 1 && end.deviceId === device.id && tagOf(end.sourceGraphName) === tag + "-POS" &&
        end.sourceUnit?.toLowerCase() === "ma" && Number.isFinite(end.value);
      if (!valid) calibration.push(label + " positioner reading missing.");
      else if (!near(end.value, open ? 20 : 4)) calibration.push(label + " current outside band.");
      return { duration: time(result.durationMs), reading: valid ? current(end.value) : missing,
        endMs: valid ? end.timeMs : null, open };
    }
    const open = stroke(true), close = stroke(false);
    // Do not let a reset at the end of a log overwrite a measured stroke.
    if (positions.length === 1 && open.endMs != null && close.endMs != null) {
      const last = open.endMs > close.endMs ? open : close;
      const series = positions[0].series;
      const later = series.points.find((p, i) => p.timeMs > last.endMs && p.valid !== false &&
        !isEventExcluded(series, i) && Number.isFinite(p.value) && near(p.value, last.open ? 4 : 20));
      if (later) calibration.push("Later reading: " + current(later.value) + " at " + new Date(later.timeMs).toISOString().slice(11, 19) + ".");
    }
    rows.push({
      timing: [device.name, open.duration, close.duration, status, timing.join(" ")],
      calibration: [device.name, positions.length === 1 ? positions[0].series.name : missing,
        normallyOpen ? "Normally open" : dual ? "Dual solenoid" : "Opens on FB rise",
        close.reading, open.reading, calibration.join(" ")],
    });
  }
  return rows;
}
