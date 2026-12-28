import React, { useState } from "react";
import { buildTestChart } from "./test-chart.js";
import { deviceCalculationTimeRange } from "./test-graph-annotations.js";
import { resolveGraphMeasurement } from "./test-graph-tools.js";
import { applicableChannel, isNotApplicable, isValve, isValvePositioner, valveRows } from "./valve-summary.js";
import { VALVE_FIELDS, valveFieldError } from "./valve-edits.js";

// Resolve against original graph identities, just as for an approved export.
// Only positioners need plotted samples for the summary table.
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
  const value = row.values[field];
  const issue = manual && valveFieldError(field, value);
  const props = {
    value, disabled, "aria-label": name, "aria-invalid": Boolean(issue),
    onChange: event => onChange(device.id, field, event.target.value),
  };
  if (note && !onChange && !value) return null;
  return <div className={manual ? "valve-manual" : ""}>
    {note && <span className="valve-note-label">{field === "travelNote" ? "Travel" : "Calibration"}</span>}
    {!onChange ? <span>{value || "—"}{current && value && " mA"}{manual && <small>Manual</small>}</span> :
      choices ? <select {...props}>{choices.map(item => <option key={item}>{item}</option>)}</select> :
      note ? <textarea {...props} rows={2} maxLength={limit} placeholder="Add a note" /> :
      current ? <div className="valve-current">
        <input {...props} maxLength={limit} inputMode="decimal" placeholder="—" />
        <span aria-hidden="true">mA</span>
      </div> :
      <input {...props} maxLength={limit} inputMode="text" placeholder="—" />}
    {manual && onChange && <div className="valve-original">
      <button type="button" disabled={disabled} aria-label={"Restore automatic " + name}
        onClick={() => onChange(device.id, field, undefined)}>Restore Auto</button>
      {auto[field] && <span>{auto[field]}{current ? " mA" : ""}</span>}
    </div>}
    {issue && <small role="alert">{issue}</small>}
  </div>;
}

const calibrationFields = ["positioner", "operation", "closedMa", "openMa"];
const columnHeading = key => VALVE_FIELDS[key].heading ?? VALVE_FIELDS[key].label;
export default function ValveTables({ run, entries, rangeFor, onChange, disabled, onSave, closed }) {
  const [expanded, setExpanded] = useState(false);
  const devices = (run.devices || []).filter(device => isValve(device) && !isNotApplicable(device.status)
    && (!device.channels.length || device.channels.some(applicableChannel)));
  if (!devices.length) return null;
  let rows = [], error = "";
  if (expanded) {
    try { rows = previewRows(run, devices, entries, rangeFor); }
    catch (failure) { error = failure.message; }
  }
  return <section className="valve-tables" aria-label="Valve summary">
    <button type="button" className="valve-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>
      <span>Valve calibration, travel times and notes</span>
      <span>{devices.length} {devices.length === 1 ? "valve" : "valves"} · {expanded ? "Hide" : onChange ? "View / edit" : "View"}</span>
    </button>
    {expanded && <div className="valve-body">
      <div className="valve-actions">
        <div>
          <p>NO = normally open. NC = normally closed. Auto uses the lowest and highest visible -POS readings.
            {" "}Targets are 4 mA closed and 20 mA open.</p>
          <p>{onChange ? "Edit times in Graph tools. Save the test run to keep your changes."
            : closed ? "This revision is closed. Start a new revision to edit this table." : "This table is read-only."}</p>
        </div>
        {onSave && <button type="button" className="button primary" aria-label="Save test run from valve summary"
          disabled={disabled} onClick={onSave}>Save test run</button>}
      </div>
      {error ? <p role="alert">{error}</p> :
        <div className="valve-scroll">
          <table aria-label="Positioner calibration and valve travel times">
            <thead><tr>
              <th scope="col">Valve</th>
              {calibrationFields.map(key => <th key={key} scope="col">{columnHeading(key)}</th>)}
              <th scope="col">Opening</th><th scope="col">Closing</th><th scope="col">Result</th><th scope="col">Notes</th>
            </tr></thead>
            <tbody>{rows.map(row => (
              <tr key={row.device.id} className={row.review ? "valve-review" : ""}>
                <th scope="row">{row.device.name}{row.review && <small>Review</small>}</th>
                {calibrationFields.map(field => <td key={field} data-label={columnHeading(field)}>
                  <ValveField field={field} row={row} onChange={onChange} disabled={disabled} />
                </td>)}
                <td data-label="Opening">{row.opening}</td>
                <td data-label="Closing">{row.closing}</td>
                <td data-label="Result">{row.status}</td>
                <td data-label="Notes"><div className="valve-notes">
                  <ValveField field="calibrationNote" row={row} onChange={onChange} disabled={disabled} />
                  <ValveField field="travelNote" row={row} onChange={onChange} disabled={disabled} />
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>}
    </div>}
  </section>;
}
