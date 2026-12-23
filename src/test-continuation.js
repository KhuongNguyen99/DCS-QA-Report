import { getDeviceTestStatus } from "./test-device-results.js";
import { resolveGraphMeasurement } from "./test-graph-tools.js";

export function previewContinuation(run, log) {
  if (log.sources.length !== 1 || log.sources[0].kind !== "log" || log.stations.length !== 1 ||
      log.unparsedEvents.length || !Number.isFinite(log.clock.startMs) || log.clock.basis !== run.clock.basis)
    throw new Error("Choose one PRONETA event log with a matching clock and no unparsed events.");
  const source = { ...log.sources[0], id: "log-" + log.sources[0].sha256 };
  if (run.sources.some(s => s.sha256 === source.sha256)) throw new Error("This file is already in the test run.");
  if (run.sources.length >= 20 || run.stations.some(s => s.id === source.stationId))
    throw new Error("Use a distinct continuation filename and stay within the 20-file limit.");
  const targets = new Map();
  const list = [];
  for (const previous of run.devices) {
    if (getDeviceTestStatus(previous) !== "Not tested") continue;
    const fresh = log.devices.find(d => d.name === previous.name && d.id === previous.id);
    if (!fresh) continue;
    const channels = structuredClone(fresh.channels);
    const tags = new Set(channels.map(c => c.symbolicName));
    if (previous.channels.some(c => !tags.has(c.symbolicName)))
      throw new Error("Missing channels for " + previous.name + ". No changes were made.");
    let count = 0;
    for (const channel of channels) for (const series of channel.series) for (const point of series.points) {
      point.sourceId = source.id;
      count++;
    }
    if (!count) throw new Error("No readings for " + previous.name);
    list.push({ name: previous.name, count });
    const replacement = { ...previous, channels, comment: "" };
    delete replacement.valveReport; // Previous calibration stays in the archived device.
    targets.set(previous.id, replacement);
  }
  if (!list.length) throw new Error("No matching Not tested devices.");
  const clock = { ...run.clock };
  if (clock.startMs == null || clock.startMs > log.clock.startMs)
    Object.assign(clock, { start: log.clock.start, startMs: log.clock.startMs });
  if (clock.endMs == null || clock.endMs < log.clock.endMs)
    Object.assign(clock, { end: log.clock.end, endMs: log.clock.endMs });
  const graphs = run.graphTools?.graphs || [];
  const retained = graphs.filter(g => !targets.has(g.deviceId));
  const archived = graphs.filter(g => targets.has(g.deviceId));
  const slots = new Set([...targets.values()].flatMap(d => d.channels.map(c => c.slot)));
  const station = { ...log.stations[0], modules: log.stations[0].modules.filter(m => slots.has(m.slot)) };
  const history = { source: source.name, version: run.runVersion,
    devices: run.devices.filter(d => targets.has(d.id)), graphs: archived };
  const data = { ...run, clock, devices: run.devices.map(d => targets.get(d.id) || d),
    sources: [...run.sources, source], stations: [...run.stations, station],
    deviceReplacements: [...(run.deviceReplacements || []), history],
    warnings: [...new Set([...run.warnings, ...log.warnings, source.name + " replaced only " + list.map(d => d.name).join(", ") + "."])] };
  if (run.graphTools) data.graphTools = { ...run.graphTools, graphs: retained };
  let kept = 0;
  for (const graph of retained) for (const m of graph.measurements || []) {
    if (targets.has(m.start.deviceId) || targets.has(m.end.deviceId))
      throw new Error("Another device uses a replaced channel in " + m.name);
    const before = resolveGraphMeasurement(run, m), after = resolveGraphMeasurement(data, m);
    if (after.status !== "resolved" || before.start?.timeMs !== after.start.timeMs || before.end?.timeMs !== after.end.timeMs)
      throw new Error("Cannot preserve " + m.name + " for " + graph.deviceId);
    kept++;
  }
  return { data, list, kept, archived: archived.flatMap(g => g.measurements || []).length };
}

// Keep the comparison stable across JSON key ordering changes after saving.
export async function retainedDigest(run, replacedIds) {
  const keep = id => !replacedIds.includes(id);
  const payload = {
    devices: run.devices.filter(d => keep(d.id)),
    graphs: (run.graphTools?.graphs || []).filter(g => keep(g.deviceId)),
    aliases: (run.graphTools?.deviceNames || []).filter(d => keep(d.deviceId))
  };
  const text = JSON.stringify(payload, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}
