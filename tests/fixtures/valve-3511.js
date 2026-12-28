import { deviceGraphEntries } from "../../src/test-graph-order.js";
import { createPointEndpoint } from "../../src/test-graph-tools.js";

// Simulate a log with an extra space in the raw CLOSE tags and a corrected
// feedback display name. Keep the original signal identities in the calculations.
export function withValve3511(run) {
  const device = { id: "device-3511", name: "V-3511", manualStatus: "Passed", status: "Not tested" };
  function channel(name, slot, number, role, events) {
    const unit = ["", "", "V", "mA"][slot];
    const points = events.map(([s, value], i) => ({
      timeMs: run.clock.startMs + s * 1000, valid: true, value, rawValue: value + unit,
      previousValue: i ? events[i - 1][1] : slot === 3 ? 4 : 0, sourceRow: 10 + i,
    }));
    return { id: name, symbolicName: name, stationId: "station-1", slot, role, status: "Not tested",
      channel: number - 1, sourceChannel: number, parameters: [],
      series: [{ id: name + "-data", name, kind: slot === 1 ? "digital" : "analog", unit, points }] };
  }
  device.channels = [
    channel("V -3511-CLOSE", 1, 1, "Close command", [[21, 1], [38, 0]]),
    channel("V-3511-OPEN", 1, 2, "Open command", [[1, 1], [19, 0]]),
    channel("V -3511-CLOSE_FB", 2, 1, "Close feedback", [[21, 0.31], [39, 0]]),
    channel("V-3511-OPEN_FB", 2, 2, "Open feedback", [[2, 0.31], [19, 0]]),
    channel("V-3511-POS", 3, 1, "Positioner", [[2, 4], [5, 5.4], [8, 10.2], [12, 17.4], [15, 20],
      [21, 20], [25, 17.3], [28, 13.1], [32, 7.4], [35, 4], [40, 4]]),
  ];
  run.devices = [device];
  run.stations = [{ id: "station-1", name: "RIO-B", modules: [] }];
  const entries = deviceGraphEntries(device);
  const deviceId = device.id, graphKey = entries[4].key;
  run.graphTools = { version: 1, deviceNames: [], graphs: [
    { deviceId, graphKey: entries[2].key, name: "V-3511-CLOSE_FB" },
    { deviceId, graphKey, measurements: ["Open", "Close"].map((name, i) => ({
      id: name, name: name + " Time", unit: "s",
      start: { kind: "trigger", deviceId, graphKey: entries[3 - i].key, operator: ">", threshold: 0.25 },
      end: createPointEndpoint(run, deviceId, graphKey, i ? 9 : 4),
    })) },
  ] };
  return run;
}
