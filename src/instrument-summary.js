import { isEventExcluded } from "./test-chart.js";
import { applicableChannel, isNotApplicable } from "./valve-summary.js";

const types = { DP: "Differential pressure transducer", PD: "Pressure transducer", TH: "RTD" };
export const instrumentColumns = ["Label", "Device", "Read value", "Unit", "Notes"];

// Match source tags, independent of display aliases, graph order and zoom.
export function instrumentLabel(device, channel, series) {
  for (const name of [series?.name, channel?.symbolicName, device?.name]) {
    const tag = String(name || "").toUpperCase().replace(/[\s\u200b]/g, "").replace(/[_‐‑–−]/g, "-");
    if (/^(DP|PD|TH)-\d+(?:#\d+|-Y)?$/.test(tag)) return tag;
  }
  return null;
}

export function isInstrumentDevice(device) {
  if (instrumentLabel(device)) return true;
  return Boolean(device?.channels?.length) && device.channels.every(channel =>
    instrumentLabel(device, channel) || (channel.series?.length &&
      channel.series.every(series => instrumentLabel(device, channel, series))));
}

export function instrumentRows(run) {
  const rows = [];
  function summarize(device, channels) {
    const labels = new Map();
    for (const channel of channels) {
      if (!applicableChannel(channel)) continue;
      for (const series of channel.series?.length ? channel.series : [null]) {
        const label = instrumentLabel(device, channel, series);
        if (!label) continue;
        if (!labels.has(label)) labels.set(label, new Map());
        const readings = labels.get(label);
        const unit = series?.unit?.trim() || "";
        if (!readings.has(unit)) readings.set(unit, null);
        // The parser preserves source order for multiple changes at one time.
        for (const [index, point] of (series?.points || []).entries()) {
          if (isEventExcluded(series, index) || point.valid === false ||
            !Number.isFinite(point.timeMs) || !Number.isFinite(point.value)) continue;
          if (!readings.get(unit) || point.timeMs >= readings.get(unit).timeMs) readings.set(unit, point);
        }
      }
    }
    for (const [label, readings] of labels) {
      if (readings.size > 1 && !readings.get("")) readings.delete("");
      for (const [unit, point] of readings) {
        const decimals = unit === "mA" ? 2 : /^°[CF]$/.test(unit) ? 1 : 0;
        const fixed = point?.value.toFixed(decimals);
        const value = !point ? "—" : Number(fixed) === point.value ? fixed : String(point.value);
        const key = JSON.stringify([device?.id ?? null, label, unit]);
        const note = run.instrumentNotes?.[key];
        rows.push({ key, cells: [label, types[label.slice(0, 2)], value, unit || "—"],
          note: typeof note === "string" ? note : "" });
      }
    }
  }
  for (const device of run.devices || []) {
    if (!isNotApplicable(device.name) && !isNotApplicable(device.status))
      summarize(device, device.channels?.length ? device.channels : [{}]);
  }
  summarize(null, run.unassignedChannels || []);
  return rows;
}
