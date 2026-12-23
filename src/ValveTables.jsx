import React, { useState } from "react";
import { buildTestChart } from "./test-chart.js";
import { deviceCalculationTimeRange } from "./test-graph-annotations.js";
import { resolveGraphMeasurement } from "./test-graph-tools.js";
import { applicableChannel, isNotApplicable, isValve, isValvePositioner, valveRows } from "./valve-summary.js";
import { VALVE_FIELDS, valveFieldError } from "./valve-edits.js";

// Resolve against original graph identities, just as for an approved export.
// Only positioners need plotted samples for the two summary tables.
function previewRows(run, devices, entries, rangeFor) {
  const charts = new Map(devices.map(device => [device, []]));
  for (const entry of entries) {
    if (!charts.has(entry.device) || !applicableChannel(entry.channel)) continue;
    charts.get(entry.device).push({
      series: entry.series,
      measurements: (entry.settings.measurements || []).map(measurement => ({
        measurement, result: resolveGraphMeasurement(run, measurement),
      })),
    });
  }
  for (const [device, graphs] of charts) {
    const timeRange = rangeFor(device.id);
    const deviceTimeRange = deviceCalculationTimeRange(device, run, graphs.flatMap(g => g.measurements));
    for (const chart of graphs) {
      if (isValvePositioner(device, chart.series)) {
        chart.observations = buildTestChart(chart.series, run.clock, { timeRange, deviceTimeRange }).points;
      }
    }
  }
  return valveRows(devices, charts);
}

function ValveField({ row, field, onChange, disabled }) {
  const { device, auto } = row;
  const { label, limit, choices, current, note } = VALVE_FIELDS[field];
  const name = label + " for " + device.name;
  const manual = Object.hasOwn(device.valveReport || {}, field);
  const value = manual ? device.valveReport[field] : auto[field];
  const issue = manual && valveFieldError(field, value);
  const props = {
    value, disabled, "aria-label": name, "aria-invalid": Boolean(issue),
    onChange: event => onChange(device.id, field, event.target.value),
  };
  return <td data-label={label} className={manual ? "valve-manual" : ""}>
    {!onChange ? <span>{value || "—"}{manual && <small>Manual</small>}</span> :
      choices ? <select {...props}>{choices.map(item => <option key={item}>{item}</option>)}</select> :
      note ? <textarea {...props} rows={2} maxLength={limit} placeholder="Add a note" /> :
      <input {...props} maxLength={limit} inputMode={current ? "decimal" : "text"} placeholder="—" />}
    {manual && onChange && <div className="valve-original">
      <button type="button" disabled={disabled} aria-label={"Restore automatic " + name}
        onClick={() => onChange(device.id, field, undefined)}>Restore Auto</button>
      {auto[field] && <span>{auto[field]}{current ? " mA" : ""}</span>}
    </div>}
    {issue && <small role="alert">{issue}</small>}
  </td>;
}

const calibrationFields = ["positioner", "operation", "closedMa", "openMa", "calibrationNote"];
export default function ValveTables({ run, entries, rangeFor, onChange, disabled, onSave, closed }) {
  const [expanded, setExpanded] = useState(false);
  const [travel, setTravel] = useState(false);
  const devices = (run.devices || []).filter(device => isValve(device) && !isNotApplicable(device.status)
    && (!device.channels.length || device.channels.some(applicableChannel)));
  if (!devices.length) return null;
  let rows = [], error = "";
  if (expanded) {
    try { rows = previewRows(run, devices, entries, rangeFor); }
    catch (failure) { error = failure.message; }
  }
  const fields = travel ? ["travelNote"] : calibrationFields;
  const title = travel ? "Valve travel times" : "Positioner calibration";
  return <section className="valve-tables" aria-label="Valve summary">
    <button type="button" className="valve-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>
      <span>Valve calibration and notes</span>
      <span>{devices.length} {devices.length === 1 ? "valve" : "valves"} · {expanded ? "Hide" : onChange ? "View / edit" : "View"}</span>
    </button>
    {expanded && <div className="valve-body">
      <div className="valve-actions">
        <div role="group" aria-label="Valve tables">
          <button type="button" aria-pressed={!travel} onClick={() => setTravel(false)}>Positioner calibration</button>
          <button type="button" aria-pressed={travel} onClick={() => setTravel(true)}>Travel times</button>
        </div>
        {onSave && <button type="button" className="button primary" aria-label="Save test run from valve tables" disabled={disabled} onClick={onSave}>Save test run</button>}
      </div>
      <p>{travel ? "Times come from Graph tools. Edit the note for each valve here."
        : "Auto uses the lowest and highest readings in the visible -POS chart. Closed is about 4 mA. Open is about 20 mA."}
        {" "}{onChange ? "Edits apply to the report only. Save the test run to keep changes."
          : closed ? "This revision is closed. Start a new revision to edit these tables." : "These tables are read-only."}</p>
      {error ? <p role="alert">{error}</p> :
        <div className="valve-scroll">
          <table aria-label={title} className={travel ? "travel-table" : "calibration-table"}>
            <thead><tr><th scope="col">Valve</th>
              {travel && <><th scope="col">Opening</th><th scope="col">Closing</th><th scope="col">Result</th></>}
              {fields.map(key => <th key={key} scope="col">{VALVE_FIELDS[key].label}</th>)}
            </tr></thead>
            <tbody>{rows.map(row => {
              const review = travel ? row.timingFlag : row.calibrationFlag;
              return <tr key={row.device.id} className={review ? "valve-review" : ""}>
                <th scope="row">{row.device.name}{review && <small>Review</small>}</th>
                {travel && <><td data-label="Opening">{row.timing[1]}</td><td data-label="Closing">{row.timing[2]}</td>
                  <td data-label="Result">{row.timing[3]}</td></>}
                {fields.map(field => <ValveField key={field} field={field} row={row} onChange={onChange} disabled={disabled} />)}
              </tr>;
            })}</tbody>
          </table>
        </div>}
    </div>}
  </section>;
}
