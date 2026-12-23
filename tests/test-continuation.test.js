import test from "node:test";
import assert from "node:assert/strict";
import { parsePronetaFiles } from "../src/proneta-parser.js";
import { previewContinuation, retainedDigest } from "../src/test-continuation.js";

async function sample() {
  const parse = day => parsePronetaFiles([{ name: "Station-log-" + day + ".csv", text:
    "Slot,Module,Description,Time Stamp\n" +
    ["V-1001", "V-1002", "V-1003"].map((tag, i) =>
      '5,AI 8xI 2-/4-wire BA V1.0,Analog input ' + tag + '-POS (' + i + ') was changed from 4 mA to 19.98 mA.,2026-11-' + day + ' 12:00:0' + i
    ).join("\n") }]);
  const run = await parse(11), log = await parse(12);
  run.runVersion = 2;
  run.devices[0].manualStatus = "Passed";
  run.devices[1].manualStatus = "Failed";
  run.devices[0].valveReport = { closedMa: "4.01" };
  run.devices[2].valveReport = { calibrationNote: "Previous calibration" };
  run.devices[2].comment = "Previous test";
  run.graphTools = { version: 1, deviceNames: [], graphs: run.devices.map(d => ({
    deviceId: d.id, graphKey: "trace", measurements: [{id:"time",name:"Test",unit:"s",
      start:{kind:"time",timeMs:run.clock.startMs},end:{kind:"time",timeMs:run.clock.endMs}}]
  })) };
  return {run,log};
}

test("only matching untested readings change, previous data and measurements remain available", async () => {
  const {run,log} = await sample(), original = structuredClone(run);
  const {data, list, kept, archived} = previewContinuation(run,log);
  assert.deepEqual(run,original);
  assert.deepEqual(list,[{name:"V-1003",count:1}]);
  assert.equal(kept,2);
  assert.equal(archived,1);
  assert.deepEqual(data.devices.slice(0,2),run.devices.slice(0,2));
  assert.deepEqual(data.deviceReplacements[0].devices,[run.devices[2]]);
  assert.equal(Object.hasOwn(data.devices[2], "valveReport"), false);
  assert.equal(data.devices[2].channels[0].series[0].points[0].sourceId,data.sources[1].id);
  assert.equal(data.clock.startMs,run.clock.startMs);
  assert.equal(data.clock.endMs,log.clock.endMs);
  const digest = r => retainedDigest(r,[run.devices[2].id]);
  assert.equal(await digest(data),await digest(run));
  const changed = structuredClone(data);
  changed.devices[0].comment = "Different";
  assert.notEqual(await digest(changed),await digest(run));
  assert.throws(()=>previewContinuation(data,log),/already/);
});

test("block cross-device references and partial channel replacements",async()=>{
  const {run,log}=await sample();
  run.graphTools.graphs[0].measurements[0].start = {kind:"trigger",deviceId:run.devices[2].id,graphKey:"trace",operator:">",threshold:0};
  assert.throws(()=>previewContinuation(run,log),/Another device/);
  log.devices[2].channels=[];
  assert.throws(()=>previewContinuation(run,log),/Missing channels/);
});
