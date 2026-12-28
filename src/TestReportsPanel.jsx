import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ContinuationImport, ContinuationHistory } from "./ContinuationImport.jsx";
import Icon from "./Icons.jsx";
import ValveTables from "./ValveTables.jsx";
import { instrumentColumns, instrumentLabel, instrumentRows, isInstrumentDevice } from "./instrument-summary.js";
import { applicableChannel, isValve } from "./valve-summary.js";
import { valveTracks, feedbackTriggers, electricalTicks } from "./valve-timing.js";
import { assertValveReports, VALVE_FIELDS } from "./valve-edits.js";
import { revisionNumber } from "./domain.js";
import PhotoGallery from "./PhotoGallery.jsx";
import { parsePronetaFiles } from "./proneta-parser.js";
import { importNoteClarification } from "./proneta-notes.js";
import { DEFAULT_TEST_SOFTWARE, importLabel, pdfRunLabels, runLabel, softwareLabel } from "./test-report-labels.js";
import { isTestTimeRange, formatSourceTime, formatTestValue, isDigitalOutputChannel, isEventExcluded, timeResolutionLabel } from "./test-chart.js";
import { buildAnnotatedTestChart, deviceCalculationTimeRange } from "./test-graph-annotations.js";
import { testCommentDraftScope, readTestCommentDrafts, writeTestCommentDraft, removeTestCommentDraft } from "./test-comment-drafts.js";
import { testCommentBlocks } from "./test-comment-format.js";
import { testTimeRangeScope, readDeviceTimeRange, saveDeviceTimeRange, resetDeviceTimeRange,
  readTestSelection, rememberTestSelection } from "./test-time-ranges.js";
import { testGraphOrderScope, normalizeGraphOrder, orderDeviceGraphs,
  readDeviceGraphOrder, saveDeviceGraphOrder, resetDeviceGraphOrder } from "./test-graph-order.js";
import { createTestEventEdit, setTestEventEdit, applyTestEventEdits } from "./test-event-edits.js";
import { UNKNOWN_TIME_ZONE, getLocalTimeZone, getTimeZoneOptions } from "./test-timezones.js";
import { isManualTestStatus, getDeviceTestStatus, hasManualTestStatus } from "./test-device-results.js";
import GraphToolsPanel, { DisplayNameEditor } from "./GraphToolsPanel.jsx";
import { emptyGraphTools, assertGraphTools, getDeviceDisplayName, getGraphSettings, runGraphEntries, createPointEndpoint, resolveGraphMeasurement } from "./test-graph-tools.js";
import "./test-reports.css";

const statusClass = (status) => status === "Passed" ? "passed" : status === "Failed" ? "failed" : "untested";
const describeTime = (clock) => Number.isFinite(clock?.startMs) && Number.isFinite(clock?.endMs)
  ? `${formatSourceTime(clock.startMs, true)} – ${formatSourceTime(clock.endMs, true)}${clock.basis === "absolute" ? " UTC" : ""}`
  : "No timestamped events in this run";
const EMPTY_SOFTWARE = { name: DEFAULT_TEST_SOFTWARE, version: "" };
const sourceHashes = sources => (sources || []).map(source => source.sha256.toLowerCase()).sort().join(",");
const valveReportsFrom = run => Object.fromEntries((run?.devices || []).filter(device => device.valveReport)
  .map(device => [device.id, device.valveReport]));
const manualStatusesFrom = run => Object.fromEntries((run?.devices || []).filter(hasManualTestStatus)
  .map(device => [device.id, device.manualStatus]));

function TestStatus({ status }) {
  return <span className={`test-status ${statusClass(status)}`}>{status || "Not tested"}</span>;
}

// Keep saved metadata intact on unrelated edits and avoid replacing text
// under the cursor while the user types a new name or version.
function MetadataInput({ value, format, onChange, ...props }) {
  const [typing, setTyping] = useState(false);
  return <input {...props} value={typing ? value : format(value)}
    onChange={event => { setTyping(true); onChange(event); }} onBlur={() => setTyping(false)} />;
}

function TestComment({ title, label = title, value, onChange, disabled, editing = true }) {
  const text = typeof value === "string" ? value : "";
  const blocks = testCommentBlocks(text);
  const hasDiagnostics = blocks.some(block => block.kind === "diagnostics");
  return <section className="test-comment" aria-label={label}>
    <h4>{title}</h4>
    {onChange && (editing || !hasDiagnostics) ? <>
      <label><span className="sr-only">{label}</span><textarea rows={3} maxLength={8000}
        value={text} onChange={event => onChange(Array.from(event.target.value).slice(0, 4000).join(""))}
        disabled={disabled} placeholder="Add a comment…" /></label>
      <small>{Array.from(text).length}/4,000 · Save with Save test run.</small>
    </> : hasDiagnostics ? blocks.map(({ kind, lines }, index) => kind === "diagnostics"
      ? <ul className="test-comment-diagnostics" key={index}>
        {lines.map((diagnostic, item) => <li key={item}>{diagnostic} <TestStatus status="Passed" /></li>)}
      </ul>
      : lines.join("\n").trim() && <p key={index}>{lines.join("\n").trim()}</p>)
    : <p className={text ? "" : "test-muted"}>{text || "No comment added."}</p>}
  </section>;
}

function DeviceTimeAxis({ clock, timeRange, onChange, warning }) {
  const [start, setStart] = useState(() => timeRange?.startMs ?? clock?.startMs);
  const [end, setEnd] = useState(() => timeRange?.endMs ?? clock?.endMs);
  const [error, setError] = useState("");
  const startHandle = useRef(null);
  const endHandle = useRef(null);
  if (!Number.isSafeInteger(clock?.startMs) || !Number.isSafeInteger(clock?.endMs) || clock.endMs <= clock.startMs) return null;
  const span = clock.endMs - clock.startMs;
  const startPercent = (start - clock.startMs) / span * 100;
  const endPercent = (end - clock.startMs) / span * 100;
  const midpoint = (startPercent + endPercent) / 2;
  const includeDate = formatSourceTime(clock.startMs, true).slice(0, 10) !== formatSourceTime(clock.endMs, true).slice(0, 10);
  const labelTime = value => formatSourceTime(value, includeDate, value % 1000 !== 0);
  function moveStart(value) {
    if (Number.isFinite(value)) setStart(Math.max(clock.startMs, Math.min(Math.round(value), end - 1)));
    setError("");
  }
  function moveEnd(value) {
    if (Number.isFinite(value)) setEnd(Math.min(clock.endMs, Math.max(Math.round(value), start + 1)));
    setError("");
  }
  return <form className="test-time-axis" aria-label="Device time axis" onSubmit={event => {
    event.preventDefault();
    const range = { startMs: start, endMs: end };
    if (!isTestTimeRange(range, clock)) {
      setError("Choose a start before the end, within the recorded run time span."); return;
    }
    setError(""); onChange(range);
  }}>
    <div className="test-time-axis-heading"><strong>Device time axis</strong><span>{timeRange ? "Manual" : "Automatic"}</span></div>
    <div className="test-time-slider-labels">
      <span>Start time<strong>{labelTime(start)}</strong></span><span>End time<strong>{labelTime(end)}</strong></span>
    </div>
    <div className="test-time-slider" role="group" aria-label="Select device time interval" onPointerDown={event => {
      if (event.target.tagName === "INPUT") return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (!bounds.width) return;
      const value = clock.startMs + Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * span;
      event.preventDefault();
      if (Math.abs(value - start) <= Math.abs(value - end)) { moveStart(value); startHandle.current?.focus(); }
      else { moveEnd(value); endHandle.current?.focus(); }
    }}>
      <div className="test-time-slider-track"><span style={{ left: `${startPercent}%`, right: `${100 - endPercent}%` }} /></div>
      <div className="test-time-slider-handle" style={{ clipPath: `inset(-8px ${100 - midpoint}% -8px -16px)` }}>
        <input ref={startHandle} name="rangeStart" type="range" aria-label="Start time" step={1}
          min={clock.startMs} max={clock.endMs} value={start} aria-valuemax={end - 1}
          aria-valuetext={formatSourceTime(start, true, start % 1000 !== 0)}
          onChange={event => moveStart(event.target.valueAsNumber)} />
      </div>
      <div className="test-time-slider-handle" style={{ clipPath: `inset(-8px -16px -8px ${midpoint}%)` }}>
        <input ref={endHandle} name="rangeEnd" type="range" aria-label="End time" step={1}
          min={clock.startMs} max={clock.endMs} value={end} aria-valuemin={start + 1}
          aria-valuetext={formatSourceTime(end, true, end % 1000 !== 0)}
          onChange={event => moveEnd(event.target.valueAsNumber)} />
      </div>
    </div>
    <div className="test-time-axis-actions">
      <button className="small-button" type="submit">Apply time range</button>
      <button className="small-button" type="button" onClick={() => {
        setStart(clock.startMs); setEnd(clock.endMs); setError(""); onChange(null);
      }}>Reset to auto</button>
    </div>
    <p>Applies to all graphs for this device and its PDF. Times use {clock.basis === "absolute" ? "UTC" : "the recorded source clock"}.</p>
    {error && <p className="field-error" role="alert">{error}</p>}
    {warning && <p className="field-error" role="alert">{warning}</p>}
  </form>;
}

function DeviceGraphOrder({ entries, onChange, warning, disabled = false }) {
  const [draggedKey, setDraggedKey] = useState(null);
  const [dropKey, setDropKey] = useState(null);
  const [announcement, setAnnouncement] = useState("");
  const dragged = useRef(null);
  const buttons = useRef(new Map());
  const pendingFocus = useRef(null);
  const nameCounts = new Map();
  const graphName = entry => entry.displayName || entry.series.name;
  for (const entry of entries) nameCounts.set(graphName(entry), (nameCounts.get(graphName(entry)) || 0) + 1);
  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    const preferred = buttons.current.get(`${pending.key}:${pending.direction}`);
    const fallback = buttons.current.get(`${pending.key}:${pending.direction === "up" ? "down" : "up"}`);
    (preferred && !preferred.disabled ? preferred : fallback)?.focus();
    pendingFocus.current = null;
  }, [entries]);
  function move(key, targetIndex, direction = null) {
    const index = entries.findIndex(entry => entry.key === key);
    if (disabled || index < 0 || index === targetIndex || targetIndex < 0 || targetIndex >= entries.length) return;
    const next = entries.map(entry => entry.key);
    next.splice(targetIndex, 0, next.splice(index, 1)[0]);
    if (direction) pendingFocus.current = { key, direction };
    onChange(next);
    setAnnouncement(`${graphName(entries[index])} moved to position ${targetIndex + 1} of ${entries.length}.`);
  }
  function finishDrag() { dragged.current = null; setDraggedKey(null); setDropKey(null); }
  return <details className="test-graph-order">
    <summary>Arrange graphs</summary>
    <p>Drag graphs or use the buttons. Your order saves in this browser and applies to this device’s PDF.</p>
    <ol aria-label="Graph order">{entries.map((entry, index) => {
      const label = nameCounts.get(graphName(entry)) > 1 ? `${graphName(entry)} (graph ${index + 1} of ${entries.length})` : graphName(entry);
      return <li key={entry.key} draggable={!disabled}
      className={[draggedKey === entry.key && "is-dragging", dropKey === entry.key && "is-drop-target"].filter(Boolean).join(" ")}
      onDragStart={event => {
        if (disabled) { event.preventDefault(); return; }
        dragged.current = entry.key; setDraggedKey(entry.key);
        if (event.dataTransfer) { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", entry.key); }
      }} onDragOver={event => {
        if (!dragged.current || dragged.current === entry.key) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        setDropKey(entry.key);
      }} onDrop={event => {
        if (!dragged.current) return;
        event.preventDefault(); move(dragged.current, index); finishDrag();
      }} onDragEnd={finishDrag}>
      <span className="test-graph-drag-handle" aria-hidden="true">⠿</span>
      <div className="test-graph-order-label"><strong>{graphName(entry)}</strong>
        <span>{entry.series.unit || (entry.series.kind === "digital" ? "State" : "Recorded value")}</span>
        <small>{entry.channel.symbolicName || `Channel ${entry.channel.channel}`}</small>
      </div>
      <div className="test-graph-order-actions">{["up", "down"].map(direction => <button key={direction} type="button" className="small-button"
        ref={button => { const key = `${entry.key}:${direction}`; if (button) buttons.current.set(key, button); else buttons.current.delete(key); }}
        disabled={disabled || (direction === "up" ? index === 0 : index === entries.length - 1)}
        aria-label={`Move ${label} ${direction}`}
        onClick={() => move(entry.key, index + (direction === "up" ? -1 : 1), direction)}>Move {direction}</button>)}</div>
    </li>;
    })}</ol>
    <button type="button" className="small-button" disabled={disabled} onClick={() => {
      onChange(null); setAnnouncement("Graph order reset to the original order.");
    }}>Reset graph order</button>
    <p className="test-graph-order-feedback" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
    {warning && <p className="field-error" role="alert">{warning}</p>}
  </details>;
}

function graphChannelGroups(device, entries) {
  const groups = [];
  for (const entry of entries) {
    let group = groups.at(-1);
    if (!group || group.channelIndex !== entry.channelIndex) {
      group = { key: entry.key, channel: entry.channel, channelIndex: entry.channelIndex, entries: [] };
      groups.push(group);
    }
    group.entries.push(entry);
  }
  for (const [channelIndex, channel] of (device?.channels || []).entries()) {
    if (entries.some(entry => entry.channelIndex === channelIndex)) continue;
    const next = groups.findIndex(group => group.channelIndex > channelIndex);
    groups.splice(next < 0 ? groups.length : next, 0, { key: `empty:${channelIndex}`, channel, channelIndex, entries: [] });
  }
  return groups;
}

function TestEventTable({ entries, seriesName = "recorded signal", onExclusionChange, disabled, restoring = false }) {
  return <div className="test-table-scroll"><table>
    <thead><tr><th>Source time</th><th>Previous</th><th>Recorded value</th><th>Source row</th>{onExclusionChange && <th>Action</th>}</tr></thead>
    <tbody>{entries.map(({ point, index }) => <tr key={index}>
      <td>{point.time || formatSourceTime(point.timeMs, true)}</td>
      <td>{point.previousRawValue ?? formatTestValue(point.previousValue)}</td>
      <td>{point.rawValue ?? formatTestValue(point.value)}{point.valid === false && " (invalid)"}</td>
      <td>{point.sourceRow}</td>
      {onExclusionChange && <td><button type="button" className={`small-button ${restoring ? "" : "test-remove"}`}
        disabled={disabled} aria-label={`${restoring ? "Restore" : "Remove"} event from ${seriesName}, ${point.sourceRow == null ? `event ${index + 1}` : `source row ${point.sourceRow}`}`}
        onClick={() => onExclusionChange(index, !restoring)}>{restoring ? "Restore" : "Remove"}</button></td>}
    </tr>)}</tbody>
  </table></div>;
}

function calculationDescription(annotation) {
  const interval = annotation.status === "resolved" && Number.isFinite(annotation.startMs) && Number.isFinite(annotation.endMs)
    ? `, from ${formatSourceTime(annotation.startMs, true, true)} to ${formatSourceTime(annotation.endMs, true, true)}` : "";
  const crop = annotation.outside ? `outside the displayed time range to the ${annotation.outside}`
    : [annotation.clippedStart && "start continues before the displayed range", annotation.clippedEnd && "end continues after the displayed range"].filter(Boolean).join(", ");
  return `${annotation.label}${interval}${crop ? `, ${crop}` : ""}`;
}

function GraphCalculationAnnotations({ chart, triggers }) {
  const segment = (line, className, key) => <line key={key} className={className}
    x1={line.from.x} y1={line.from.y} x2={line.to.x} y2={line.to.y}
    strokeDashoffset={className === "test-calculation-guide" ? line.from.y % 8 : undefined} />;
  return <g className="test-calculation-annotations" pointerEvents="none">
    {chart.annotations.flatMap(annotation => annotation.guides.map((line, index) =>
      !triggers?.has(line.from.x) && segment(line, "test-calculation-guide", `${annotation.id}:guide:${index}`)))}
    {chart.annotations.map(annotation => <g key={annotation.id} className="test-calculation-annotation"
      data-calculation-id={annotation.id} data-status={annotation.status}
      data-clipped-start={annotation.clippedStart || undefined} data-clipped-end={annotation.clippedEnd || undefined}
      data-outside={annotation.outside || undefined} role="img" aria-label={calculationDescription(annotation)}>
      <title>{calculationDescription(annotation)}</title>
      {annotation.arrow && segment(annotation.arrow, "test-calculation-arrow")}
      {annotation.arrowheads.map((line, index) => segment(line, "test-calculation-arrowhead", index))}
      {annotation.continuations.map((line, index) => segment(line, "test-calculation-continuation", index))}
      {annotation.marker && segment(annotation.marker, "test-calculation-marker")}
      <rect className="test-calculation-label-background" x={annotation.labelBox.left} y={annotation.labelBox.top}
        width={annotation.labelBox.width} height={annotation.labelBox.height} rx={3} />
      {annotation.labelLines.map((line, index) => <text key={index} className="test-calculation-label"
        x={line.x} y={line.y} textAnchor="middle" style={{ fontSize: chart.annotationLayout.fontSize }}>{line.text}</text>)}
    </g>)}
  </g>;
}

function ChartTraces({ chart, series, canPick, picker, pick, timing = false, showTime = true }) {
  const { plot } = chart;
  return <>
    {(timing ? electricalTicks(chart) : chart.yTicks).map((tick, index) => <g key={`y-${index}`}>
      <line x1={plot.left} y1={tick.y} x2={plot.left + plot.width} y2={tick.y} className="test-gridline" />
      <text x={plot.left - 8} y={tick.y + 4} textAnchor="end">{tick.label}</text>
    </g>)}
    {chart.xTicks.map((tick, index) => <g key={`x-${index}`} className="test-x-tick">
      <line x1={tick.x} y1={plot.top} x2={tick.x} y2={plot.top + plot.height} className="test-gridline" />
      {showTime && <text x={tick.x} y={plot.top + plot.height + 21} textAnchor="middle">{tick.label}</text>}
      {showTime && tick.dateLabel && <text x={tick.x} y={plot.top + plot.height + 37} textAnchor="middle">{tick.dateLabel}</text>}
    </g>)}
    {!timing && <GraphCalculationAnnotations chart={chart} />}
    {chart.connections.map((segment, index) => <line key={`trace-${index}`}
      x1={segment.from.x} y1={segment.from.y} x2={segment.to.x} y2={segment.to.y} className="test-trace" />)}
    {chart.curves.map((curve, index) => <path key={`curve-${index}`} className="test-trace test-smooth-trace"
      d={`M ${curve.from.x} ${curve.from.y} C ${curve.control1.x} ${curve.control1.y} ${curve.control2.x} ${curve.control2.y} ${curve.to.x} ${curve.to.y}`} />)}
    {chart.leading && <line x1={chart.leading.from.x} y1={chart.leading.from.y}
      x2={chart.leading.to.x} y2={chart.leading.to.y} className="test-held-value test-initial-state">
      <title>{chart.initialLabel} before the first recorded change</title>
    </line>}
    {chart.extension && <line x1={chart.extension.from.x} y1={chart.extension.from.y}
      x2={chart.extension.to.x} y2={chart.extension.to.y} className="test-held-value">
      <title>Last recorded value held to the end of the graph</title>
    </line>}
    {chart.points.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r={canPick ? 7 : timing ? 2.4 : 3}
      className={`test-observation${canPick ? " is-pickable" : ""}`} data-point-index={point.pointIndex}
      role={canPick ? "button" : undefined} tabIndex={canPick ? 0 : undefined}
      aria-label={canPick ? `Choose ${picker.field}: ${formatSourceTime(point.timeMs, true, true)}, ${formatTestValue(point.value)} ${chart.unit}, source row ${point.sourceRow ?? point.pointIndex + 1}` : undefined}
      onClick={canPick ? () => pick(point) : undefined} onKeyDown={event => {
        if (canPick && ["Enter", " "].includes(event.key)) { event.preventDefault(); pick(point); }
      }}>
      <title>{point.loggedTimeMs !== undefined && `Logged at ${formatSourceTime(point.loggedTimeMs, true)} · Shown at `}{formatSourceTime(point.timeMs, true)}: {formatTestValue(point.value)} {series.unit} · source row {point.sourceRow}</title>
    </circle>)}
    {chart.invalidPoints.filter(point => point.x !== null).map((point, index) =>
      <path key={`invalid-${index}`} d={`M${point.x - 4} ${plot.top + plot.height - 4}l8 8m-8 0l8 -8`} className="test-invalid-observation">
        <title>{point.time}: invalid reading {point.rawValue}</title>
      </path>)}
  </>;
}

function buildValveDiagram(run, device, entries, timeRange, deviceTimeRange) {
  if (!isValve(device)) return null;
  const signals = valveTracks(entries.filter(entry => applicableChannel(entry.channel)).map(entry => ({
    series: entry.series, channel: entry.channel, symbolicName: entry.channel.symbolicName,
    deviceName: device.name, deviceId: device.id, graphKey: entry.key, name: entry.displayName,
  })), device.valveReport?.operation);
  if (!signals.length) return null;
  const labels = pdfRunLabels(run, 1);
  const stations = new Map((run.stations || []).map((station, i) => [station.id, labels.station(station.name, i)]));
  const width = 860, gap = 21;
  let top = 12;
  const rows = signals.map(signal => {
    const { chart, role } = signal;
    const settings = getGraphSettings(run.graphTools, device.id, chart.graphKey);
    const measurements = (settings.measurements || []).map(measurement => ({
      measurement, result: resolveGraphMeasurement(run, measurement),
    }));
    const height = role === "POS" ? 145 : signals.length > 3 ? 64 : 91;
    const geometry = buildAnnotatedTestChart(signal.plotSeries, run.clock, {
      width, height, padding: { left: 215, right: 42, top: 0, bottom: 0 },
      tickCount: 7, style: settings.style || "auto", measurements, timeRange, deviceTimeRange,
      showInitialState: isDigitalOutputChannel(chart.channel),
    });
    const row = { ...signal, geometry, top, measurements, station: stations.get(chart.channel.stationId) };
    top += geometry.height + gap;
    return row;
  });
  const bottom = top - gap;
  const height = bottom + (rows[0].geometry.xTicks.some(tick => tick.dateLabel) ? 49 : 35);
  return { width, height, bottom, rows, triggers: feedbackTriggers(rows) };
}

function ValveDiagram({ diagram, name, clock }) {
  const { width, height, bottom, rows, triggers } = diagram;
  const { startMs, endMs } = rows[0].geometry.domain;
  return <figure className="valve-timing">
    <figcaption><strong>Valve timing diagram</strong>
      {triggers.size > 0 && <span><i aria-hidden="true" />Feedback trigger</span>}
    </figcaption>
    <div className="test-chart-scroll" tabIndex={0} role="region" aria-label={name + " timing diagram"}>
      <svg viewBox={`0 0 ${width} ${height}`} role="group" data-time-start={startMs} data-time-end={endMs}
        aria-label={name + " signals, " + describeTime({ ...clock, startMs, endMs })}>
        {rows.map(({ chart, title, source, geometry, top, role, station }) => {
          const { channel } = chart;
          const middle = geometry.plot.top + geometry.plot.height / 2;
          const number = String(channel.sourceChannel ?? channel.channel ?? "—").replace(/^channel\s+/i, "");
          const location = [station, "Slot " + (channel.slot ?? "—"), "Ch " + number].filter(Boolean).join(" · ");
          const resolution = timeResolutionLabel(chart.series);
          return <g key={chart.graphKey} transform={`translate(0 ${top})`} data-signal={role}
            role="img" aria-label={[title, geometry.unit, location, resolution].join(", ")}>
            <title>{source ? title + " · " + source : title}</title>
            <text x="14" y={middle - 19} className="valve-signal-name">{title.length > 19 ? title.slice(0, 18) + "…" : title}</text>
            <text x="14" y={middle - 3}>{role === "POS" ? "Positioner current" : role.endsWith("FB") ? "Feedback voltage" : "Valve command"} ({geometry.unit})</text>
            <text x="14" y={middle + 12}>{location.length > 25 ? location.slice(0, 24) + "…" : location}</text>
            <text x="14" y={middle + 27}>{resolution}</text>
            <ChartTraces chart={geometry} series={chart.series} timing showTime={geometry === rows.at(-1).geometry} />
          </g>;
        })}
        <g className="valve-trigger-markers" pointerEvents="none">
          {[...triggers].map(([x, markers]) => <g key={x}>
            <line className="valve-trigger" x1={x} x2={x} y1={7} y2={bottom + 5} />
            {[...markers].map(y => <circle key={y} cx={x} cy={y} r="4" />)}
          </g>)}
        </g>
        {rows.map(({ chart, geometry, top }) => <g key={chart.graphKey} transform={`translate(0 ${top})`}>
          <GraphCalculationAnnotations chart={geometry} triggers={triggers} />
        </g>)}
      </svg>
    </div>
  </figure>;
}

function DeviceGraphs({ run, device, entries, timeRange, deviceTimeRange, children }) {
  const diagram = useMemo(() => {
    try { return buildValveDiagram(run, device, entries, timeRange, deviceTimeRange); }
    catch (error) { return { error }; }
  }, [run, device, entries, timeRange, deviceTimeRange]);
  if (!diagram) return children;
  if (diagram.error) return <>
    <p className="field-error">Could not draw the timing diagram. {diagram.error.message}</p>
    {children}
  </>;
  const review = diagram.rows.length !== entries.length ||
    device.channels.some(channel => channel.status === "Failed" || channel.comment || !channel.series?.length);
  return <>
    <ValveDiagram diagram={diagram} name={getDeviceDisplayName(device, run.graphTools)} clock={run.clock} />
    <details key={device.id} className="valve-signal-details" open={review}>
      <summary>Individual graphs, tools and recorded events</summary>
      {children}
    </details>
  </>;
}

function InstrumentSummary({ run, onChange, disabled }) {
  const rows = useMemo(() => instrumentRows(run), [run]);
  if (!rows.length) return null;
  return <details className="instrument-summary" open>
    <summary>Instrument Summary</summary>
    {onChange && <p className="test-muted">Select Save test run to save instrument notes.</p>}
    <div className="test-table-scroll">
      <table aria-label="Instrument Summary">
        <thead><tr>{instrumentColumns.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{rows.map(({ key, cells, note }) => <tr key={key}>
          {cells.map((value, j) => <td key={instrumentColumns[j]}>{value}</td>)}
          <td>{onChange ? <textarea rows={2} placeholder="Add a note" aria-label={"Note for " + cells[0] + " (" + cells[3] + ")"}
            disabled={disabled} value={note} maxLength={8000}
            onChange={event => onChange(key, Array.from(event.target.value).slice(0, 4000).join(""))} /> : note}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details>;
}

function RecordedEvents({ series, onExclusionChange, editsDisabled }) {
  const entries = series.points.map((point, index) => ({ point, index }));
  const retained = entries.filter(({ index }) => !isEventExcluded(series, index));
  const removed = entries.filter(({ index }) => isEventExcluded(series, index));
  return <>
    <details className="test-events"><summary>View recorded events ({retained.length})</summary>
      <TestEventTable entries={retained} seriesName={series.name} onExclusionChange={onExclusionChange} disabled={editsDisabled} />
    </details>
    {removed.length > 0 && <details className="test-events test-removed-events"><summary>Removed events ({removed.length})</summary>
      <TestEventTable entries={removed} seriesName={series.name} onExclusionChange={onExclusionChange} disabled={editsDisabled} restoring />
    </details>}
  </>;
}

export function TestSeriesChart({ series, clock, timeRange = null, deviceTimeRange = null, onExclusionChange, editsDisabled = false, showInitialState = false,
  run, deviceId, graphKey, settings = {}, graphChoices = [], graphEditorScope, onGraphSettingsChange, onGraphEditorDirty }) {
  const [picker, setPicker] = useState(null);
  const [pickError, setPickError] = useState("");
  const figure = useRef(null);
  const cancelPicking = useCallback(() => { setPicker(null); setPickError(""); }, []);
  const canPick = Boolean(picker && onGraphSettingsChange && !editsDisabled);
  const displayName = settings.name || series.name;
  const measurements = useMemo(() => (settings.measurements || []).map(measurement => ({ measurement,
    result: resolveGraphMeasurement(run, measurement) })), [settings.measurements, run]);
  useEffect(() => { if (picker) figure.current?.querySelector('.test-observation[role="button"]')?.focus(); }, [picker]);
  useEffect(() => { if (!onGraphSettingsChange || editsDisabled) setPicker(null); }, [onGraphSettingsChange, editsDisabled]);
  function pick(point) {
    if (!canPick) return;
    try { picker.choose(createPointEndpoint(run, deviceId, graphKey, point.pointIndex)); setPicker(null); setPickError(""); }
    catch (failure) { setPickError(failure.message); }
  }
  let chart;
  try { chart = buildAnnotatedTestChart(series, clock, { measurements, timeRange, deviceTimeRange, showInitialState, style: settings.style || "auto" }); }
  catch (e) { return <p className="field-error">{e.message}</p>; }
  const graphClock = { ...clock, startMs: chart.domain.startMs, endMs: chart.domain.endMs };
  const calculationSummary = chart.annotations.map(calculationDescription).join("; ");
  return (
    <figure className="test-chart" ref={figure} onKeyDown={event => { if (event.key === "Escape" && picker) { event.preventDefault(); setPicker(null); } }}>
      <figcaption>
        <div>
          <strong>{displayName}</strong>
          {displayName !== series.name && <small>Source: {series.name}</small>}
          <small>{timeResolutionLabel(series)}</small>
        </div>
        <span>{chart.unit}</span>
      </figcaption>
      {canPick && <div className="test-point-picker" role="status">
        <strong>Picking {picker.field} point on {displayName}</strong>
        <p>Choose a recorded dot with the pointer or keyboard. You can also choose Manual time in the calculation editor.</p>
        {!chart.points.length && <p>No recorded points are visible. Reset the time range or enter a manual time.</p>}
        <button type="button" className="small-button" onClick={() => setPicker(null)}>Cancel point picking</button>
      </div>}
      {pickError && <p className="field-error" role="alert">{pickError}</p>}
      <div className="test-chart-scroll">
        <svg viewBox={`0 0 ${chart.width} ${chart.height}`} role={canPick ? "group" : "img"}
          aria-label={`${displayName}: ${chart.observedCount} recorded values, ${describeTime(graphClock)}${chart.initialLabel ? `, ${chart.initialLabel}` : ""}${calculationSummary ? `. Calculations: ${calculationSummary}` : ""}`}
          data-time-start={chart.domain.startMs} data-time-end={chart.domain.endMs}>
          <ChartTraces chart={chart} series={series} canPick={canPick} picker={picker} pick={pick} />
        </svg>
      </div>
      <p>{chart.initialLabel && <>{chart.initialLabel}. </>}{chart.manualTimeRange ? `${chart.visibleObservedCount} of ${chart.observedCount}` : chart.observedCount} recorded change values{chart.manualTimeRange && " shown"}{chart.invalidCount ? ` · ${chart.invalidCount} invalid readings` : ""}{chart.excludedCount ? ` · ${chart.excludedCount} removed events` : ""}. {chart.interpolation === "step" ? series.kind === "digital" ? "Steps connect recorded states" : "Steps hold each recorded value until the next reading" : chart.interpolation === "smooth" ? "Smooth curves connect recorded readings" : "Lines connect recorded readings"}; the dashed tail holds the last value to the graph end. {chart.manualTimeRange ? "The manual device time range applies; readings outside it remain in the recorded events." : "All graphs for this device share the same automatic time axis."}{clock.basis === "absolute" && " Times are UTC."}</p>
      {run && graphKey && <GraphToolsPanel run={run} deviceId={deviceId} graphKey={graphKey} sourceName={series.name} settings={settings}
        graphChoices={graphChoices} graphTimeRange={chart.domain} scope={graphEditorScope} canEdit={Boolean(onGraphSettingsChange)} disabled={editsDisabled}
        editorKey={JSON.stringify([run.id, deviceId, graphKey])} onDirtyChange={onGraphEditorDirty} onChange={onGraphSettingsChange}
        picking={canPick ? picker.field : null} onStartPick={(field, choose) => { setPicker({ field, choose }); setPickError(""); }}
        onCancelPick={cancelPicking} />}
      <RecordedEvents series={series} onExclusionChange={onExclusionChange} editsDisabled={editsDisabled} />
    </figure>
  );
}

function Parameters({ parameters = [], title = "Set parameters" }) {
  if (!parameters.length) return <p className="test-muted">No saved parameters were supplied for this channel.</p>;
  return <details className="test-parameters">
    <summary>{title} ({parameters.length})</summary>
    <div className="test-table-scroll"><table>
      <thead><tr><th>Parameter</th><th>Selected value</th><th>Record</th></tr></thead>
      <tbody>{parameters.map((parameter, index) => <tr key={index}>
        <td>{parameter.name}{parameter.help && <small>{parameter.help}</small>}</td>
        <td><strong>{String(parameter.value ?? parameter.rawValue ?? "—")}{parameter.unit ? ` ${parameter.unit}` : ""}</strong>
          {parameter.enumId && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(String(parameter.value)) && String(parameter.value) === String(parameter.rawValue) && <small>Encoded selection</small>}
          {parameter.rawValue != null && String(parameter.value) !== String(parameter.rawValue) && <small>Raw: {String(parameter.rawValue)}</small>}</td>
        <td>{parameter.recordIndex ?? "—"}</td>
      </tr>)}</tbody>
    </table></div>
  </details>;
}

export function TestRunDetail({ run, runId = run.id, onCommentChange, commentsDisabled = false, editingComments = true,
  timeRangeScope = null, selectionScope = null, rangeOverrides = {}, onTimeRangeChange, onEventExclusionChange,
  graphOrderScope = null, orderOverrides = {}, onGraphOrderChange,
  onGraphToolsChange, onManualStatusChange, onValveChange, onInstrumentNoteChange, onSaveRun, closed, graphEditorDirty = false, onGraphEditorDirty, graphEditorScope }) {
  const resultId = useId();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(() => readTestSelection(selectionScope, runId));
  const [localRanges, setLocalRanges] = useState({});
  const [localOrders, setLocalOrders] = useState({});
  const devices = run.devices || [];
  const shown = useMemo(() => devices.filter(device => `${getDeviceDisplayName(device, run.graphTools)} ${device.name} ${getDeviceTestStatus(device)}`.toLowerCase().includes(search.toLowerCase())), [devices, run.graphTools, search]);
  const device = shown.find(item => item.id === selected) || shown[0];
  const displayDeviceName = getDeviceDisplayName(device, run.graphTools);
  const allEntries = useMemo(() => runGraphEntries(run), [run]);
  const graphChoices = useMemo(() => allEntries.filter(entry =>
    !instrumentLabel(entry.device, entry.channel, entry.series)), [allEntries]);
  const availableGraphs = new Set(allEntries.map(entry => JSON.stringify([entry.deviceId, entry.graphKey])));
  const unmatchedTools = (run.graphTools?.graphs || []).filter(entry => !availableGraphs.has(JSON.stringify([entry.deviceId, entry.graphKey])));
  const rangeKey = id => JSON.stringify([timeRangeScope, runId, id, run.clock?.startMs, run.clock?.endMs]);
  const viewKey = rangeKey(device?.id);
  const storedRange = useMemo(() => readDeviceTimeRange(timeRangeScope, runId, device?.id, run.clock),
    [timeRangeScope, runId, device?.id, run.clock?.startMs, run.clock?.endMs]);
  function rangeFor(id) {
    const override = rangeOverrides[id];
    return localRanges[rangeKey(id)] || (Object.hasOwn(rangeOverrides, id)
      && (override === null || isTestTimeRange(override, run.clock)) ? { range: override, error: "" }
      : id === device?.id ? storedRange : readDeviceTimeRange(timeRangeScope, runId, id, run.clock));
  }
  const chosenRange = rangeFor(device?.id);
  const automaticRange = useMemo(() => deviceCalculationTimeRange(device, run), [device, run]);
  const sliderClock = { ...run.clock,
    startMs: Math.min(automaticRange.startMs, chosenRange.range?.startMs ?? automaticRange.startMs),
    endMs: Math.max(automaticRange.endMs, chosenRange.range?.endMs ?? automaticRange.endMs) };
  const sliderKey = JSON.stringify([viewKey, sliderClock.startMs, sliderClock.endMs, chosenRange.range]);
  const orderViewKey = JSON.stringify([graphOrderScope, runId, device?.id]);
  const storedOrder = useMemo(() => readDeviceGraphOrder(graphOrderScope, runId, device), [graphOrderScope, runId, device]);
  const chosenOrder = localOrders[orderViewKey] || (Object.hasOwn(orderOverrides, device?.id)
    ? { order: orderOverrides[device?.id], error: "" } : storedOrder);
  const orderedGraphs = useMemo(() => orderDeviceGraphs(device, chosenOrder.order).map(entry => ({ ...entry,
    displayName: getGraphSettings(run.graphTools, device?.id, entry.key).name || entry.series.name })), [device, chosenOrder.order, run.graphTools]);
  const graphGroups = graphChannelGroups(device, orderedGraphs);
  const visibleGraphs = orderedGraphs.filter(entry => !instrumentLabel(device, entry.channel, entry.series));
  function changeTimeRange(range) {
    const error = range ? saveDeviceTimeRange(timeRangeScope, runId, device.id, run.clock, range)
      : resetDeviceTimeRange(timeRangeScope, runId, device.id);
    setLocalRanges(previous => ({ ...previous, [viewKey]: { range, error } }));
    onTimeRangeChange?.(timeRangeScope, runId, device.id, range);
  }
  function changeGraphOrder(order) {
    if (graphEditorDirty) return;
    const normalized = order === null ? null : normalizeGraphOrder(device, order);
    const error = normalized ? saveDeviceGraphOrder(graphOrderScope, runId, device, normalized)
      : resetDeviceGraphOrder(graphOrderScope, runId, device.id);
    setLocalOrders(previous => ({ ...previous, [orderViewKey]: { order: normalized, error } }));
    onGraphOrderChange?.(graphOrderScope, runId, device.id, normalized);
  }
  const counts = devices.reduce((result, item) => {
    const status = getDeviceTestStatus(item);
    return { ...result, [status]: (result[status] || 0) + 1 };
  }, {});
  const noteClarification = importNoteClarification(run.warnings);
  return <div className="test-run-detail">
    <div className="test-run-facts">
      <div><span>Software</span><strong>{softwareLabel(run.software?.name)} {importLabel(run.software?.version) || "— version required"}</strong></div>
      <div><span>Run time span</span><strong>{describeTime(run.clock)}</strong><small>{run.clock?.basis === "absolute" ? "Graphs use UTC. Original event timestamps retain their source offsets." : run.clock?.timeZone || "Source clock, timezone not recorded"}</small></div>
      <div><span>Device results</span><strong>{counts.Passed || 0} passed · {counts.Failed || 0} failed · {counts["Not tested"] || 0} not tested</strong></div>
    </div>
    <p className="test-meaning">Your manual assessment takes precedence over the recorded result. Graphs show signal changes in their original units.</p>
    <InstrumentSummary run={run} onChange={onInstrumentNoteChange} disabled={commentsDisabled || graphEditorDirty} />
    <ValveTables run={run} entries={graphChoices} rangeFor={id => rangeFor(id).range}
      onChange={onValveChange} disabled={commentsDisabled || graphEditorDirty} onSave={onSaveRun} closed={closed} />
    {unmatchedTools.length > 0 && <details className="test-unmatched-graph-tools" open>
      <summary>{unmatchedTools.length} saved graph configuration{unmatchedTools.length === 1 ? " has" : "s have"} no matching graph</summary>
      <p>These names, styles, and calculations are retained. Restore the matching source files to view them with their graph.</p>
      <ul>{unmatchedTools.map(item => <li key={JSON.stringify([item.deviceId, item.graphKey])}>{item.name || "Previously configured graph"}
        {item.measurements?.length ? ` · ${item.measurements.map(measurement => measurement.name).join(", ")}` : ""}</li>)}</ul>
    </details>}
    <TestComment title="Overall test run comment" value={run.comment} disabled={commentsDisabled} editing={editingComments}
      onChange={onCommentChange && (value => onCommentChange(null, value))} />
    {run.warnings?.length > 0 && <details className="test-import-notes" open>
      <summary>Import notes ({run.warnings.length})</summary>
      {noteClarification && <p>{noteClarification}</p>}
      <ul>{run.warnings.map((warning, index) => <li key={index}>{importLabel(warning)}</li>)}</ul>
    </details>}
    <div className="test-device-layout">
      <aside className="test-device-picker" aria-label="Tested devices">
        <label className="test-search">Find a device<input type="search" value={search} disabled={graphEditorDirty} onChange={event => setSearch(event.target.value)} placeholder="Device name or result…" /></label>
        <div className="test-device-list">{shown.map(item => <button type="button" key={item.id}
          className={device?.id === item.id ? "selected" : ""} aria-pressed={device?.id === item.id} disabled={graphEditorDirty} onClick={() => {
            setSelected(item.id);
            rememberTestSelection(selectionScope, item.id, runId);
          }}>
          <strong>{getDeviceDisplayName(item, run.graphTools)}</strong><TestStatus status={getDeviceTestStatus(item)} />
        </button>)}</div>
        {!shown.length && <p className="test-muted">No matching device.</p>}
      </aside>
      <section className="test-device-content" aria-label="Device test results">
        {device ? <>
          <div className="test-device-heading"><div><h3>{displayDeviceName}</h3>{displayDeviceName !== device.name && <small>Source: {device.name}</small>}</div><TestStatus status={getDeviceTestStatus(device)} /></div>
          <section className="test-device-result" aria-label="Device test result">
            <div className="test-device-result-control"><label htmlFor={resultId}>Test result</label>
            <select id={resultId} value={hasManualTestStatus(device) ? device.manualStatus : ""}
              disabled={!onManualStatusChange || commentsDisabled || graphEditorDirty}
              onChange={event => onManualStatusChange?.(device.id, event.target.value || null)}>
              <option value="">Use recorded result{!hasManualTestStatus(device) && ` (${device.status || "Not tested"})`}</option>
              <option value="Passed">Passed</option><option value="Failed">Failed</option>
            </select></div>
            <p>{hasManualTestStatus(device) ? "Manual assessment" : "Recorded result"}: <strong>{getDeviceTestStatus(device)}</strong>.
              {onManualStatusChange && <> Save your selection with <strong>Save test run</strong>.</>}</p>
          </section>
          <details className="test-device-name-tools"><summary>{onGraphToolsChange ? "Rename device" : "Device display name"}</summary>
            <DisplayNameEditor kind="device" sourceName={device.name} value={run.graphTools?.deviceNames?.find(item => item.deviceId === device.id)?.name}
              scope={graphEditorScope} canEdit={Boolean(onGraphToolsChange)} disabled={commentsDisabled}
              editorKey={JSON.stringify([runId, device.id, "device-name"])} onDirtyChange={onGraphEditorDirty}
              onApply={name => onGraphToolsChange(previous => ({ ...previous,
                deviceNames: [...previous.deviceNames.filter(item => item.deviceId !== device.id), ...(name === null ? [] : [{ deviceId: device.id, name }])] }))} />
            {!onGraphToolsChange && <p>{displayDeviceName}{displayDeviceName !== device.name ? ` · Source: ${device.name}` : ""}</p>}
          </details>
          {!isInstrumentDevice(device) && <DeviceTimeAxis key={sliderKey} clock={sliderClock} timeRange={chosenRange.range}
            onChange={changeTimeRange} warning={chosenRange.error} />}
          <DeviceGraphs run={run} device={device} entries={visibleGraphs} timeRange={chosenRange.range} deviceTimeRange={automaticRange}>
          {visibleGraphs.length > 1 && <DeviceGraphOrder key={orderViewKey} entries={visibleGraphs}
            onChange={changeGraphOrder} warning={chosenOrder.error} disabled={graphEditorDirty} />}
          {graphGroups.map(group => {
            const { channel } = group;
            const station = run.stations?.find(item => item.id === channel.stationId);
            const module = station?.modules?.find(item => item.slot === channel.slot);
            const showWiring = !hasManualTestStatus(device) || channel.status === "Failed";
            return <section className="test-channel" key={group.key}>
              <div className="test-channel-heading"><div><h4>{channel.symbolicName}</h4>
                <p>{importLabel(station?.name || channel.stationId)} · Slot {channel.slot} · Channel {channel.channel}
                  {channel.sourceChannel !== channel.channel && ` (CSV channel ${channel.sourceChannel})`} · {channel.role}</p>
                {module?.name && <small>{module.name}</small>}</div>
                {showWiring && <span className="test-channel-result"><small>Wiring check</small><TestStatus status={channel.status} /></span>}</div>
              {showWiring && <p className="test-source-result">Wiring status: <strong>{channel.rawStatus || "Not recorded"}</strong></p>}
              {channel.comment && <p className="test-source-result">Tester comment: {channel.comment}</p>}
              {!group.entries.length && <p className="test-muted">No signal changes were recorded for this channel in the supplied logs.</p>}
              {group.entries.map(({ key, series, seriesIndex }) => {
                const changeExclusion = onEventExclusionChange && ((pointIndex, excluded) =>
                  onEventExclusionChange(device.id, channel.id, seriesIndex, pointIndex, excluded));
                if (instrumentLabel(device, channel, series))
                  return <RecordedEvents key={key} series={series} editsDisabled={commentsDisabled} onExclusionChange={changeExclusion} />;
                return <TestSeriesChart key={key} series={series} clock={run.clock}
                  timeRange={chosenRange.range} deviceTimeRange={automaticRange}
                  run={run} deviceId={device.id} graphKey={key} settings={getGraphSettings(run.graphTools, device.id, key)}
                  graphChoices={graphChoices} graphEditorScope={graphEditorScope} onGraphEditorDirty={onGraphEditorDirty}
                  onGraphSettingsChange={onGraphToolsChange && (settings => onGraphToolsChange(previous => {
                    const next = { ...settings, deviceId: device.id, graphKey: key };
                    const position = previous.graphs.findIndex(item => item.deviceId === device.id && item.graphKey === key);
                    return { ...previous, graphs: position < 0 ? [...previous.graphs, next]
                      : previous.graphs.map((item, index) => index === position ? next : item) };
                  }))}
                  editsDisabled={commentsDisabled} showInitialState={isDigitalOutputChannel(channel)}
                  onExclusionChange={changeExclusion} />;
              })}
              <Parameters parameters={channel.parameters} />
              {module?.parameters?.length > 0 && <Parameters parameters={module.parameters} title="Shared module parameters" />}
            </section>;
          })}
          </DeviceGraphs>
          <TestComment title="Device comment" label={`Device comment for ${displayDeviceName}`} value={device.comment} editing={editingComments}
            disabled={commentsDisabled} onChange={onCommentChange && (value => onCommentChange(device.id, value))} />
        </> : <p className="test-muted">No named device results to display.</p>}
      </section>
    </div>
    <details className="test-sources"><summary>Source files and station details ({run.sources?.length || 0})</summary>
      <div className="test-table-scroll"><table><thead><tr><th>File</th><th>Type</th><th>Station</th><th>SHA-256</th></tr></thead>
        <tbody>{(run.sources || []).map(source => <tr key={source.id}><td>{importLabel(source.name)}</td><td>{source.kind}</td><td>{importLabel(source.stationId) || "Unassigned"}</td><td className="test-hash">{source.sha256}</td></tr>)}</tbody></table></div>
      {(run.stations || []).map(station => <div key={station.id} className="test-station"><h4>{importLabel(station.name)}</h4><p>Serial: {station.serialNumber || "Not supplied"} · MAC: {station.macAddress || "Not supplied"}</p>
        <div className="test-table-scroll"><table><thead><tr><th>Slot</th><th>Module</th><th>Order number</th><th>Serial number</th></tr></thead>
          <tbody>{(station.modules || []).map(module => <tr key={module.slot}><td>{module.slot}</td><td>{module.name}</td><td>{module.orderNumber || "—"}</td><td>{module.serialNumber || "—"}</td></tr>)}</tbody></table></div>
      </div>)}
    </details>
    {run.unassignedChannels?.length > 0 && <details className="test-sources"><summary>Unassigned or not applicable channels ({run.unassignedChannels.length})</summary>
      <div className="test-table-scroll"><table><thead><tr><th>Station / slot / channel</th><th>Symbolic name</th><th>Recorded status</th></tr></thead>
        <tbody>{run.unassignedChannels.map((channel, index) => <tr key={channel.id || index}><td>{importLabel(channel.stationId)} / {channel.slot} / {channel.channel}</td><td>{channel.symbolicName || "Unnamed"}</td><td>{channel.rawStatus || "Not recorded"}</td></tr>)}</tbody></table></div>
    </details>}
    {run.unparsedEvents?.length > 0 && <details className="test-sources"><summary>Events requiring review ({run.unparsedEvents.length})</summary>
      <p className="test-muted">These original events could not be assigned safely to a graph. Review their source time, channel, and description.</p>
      <div className="test-table-scroll"><table><thead><tr><th>Source / row</th><th>Source time</th><th>Original event</th><th>Import note</th></tr></thead>
        <tbody>{run.unparsedEvents.map((event, index) => <tr key={index}><td>{importLabel(run.sources?.find(source => source.id === event.sourceId)?.name || event.sourceId)} / {event.sourceRow}</td>
          <td>{event.time || "Not recorded"}</td><td>{event.description}</td><td>{event.reason}</td></tr>)}</tbody></table></div>
    </details>}
  </div>;
}

// Older drafts have no common base snapshot. Only replay event edits whose
// original source identities still match, keeping the latest shared content.
function previewEventMerge(run, draft) {
  if (sourceHashes(run.sources) !== sourceHashes(draft.sources))
    throw new Error("The source files changed. The local edits have been kept.");
  const differences = [];
  const compare = (field, local, shared) => {
    if (local !== shared) differences.push(field + " (local: " + (local || "empty") + ", shared: " + (shared || "empty") + ")");
  };
  compare("Test run", draft.name, run.name);
  compare("Software", draft.software.name, run.software.name);
  compare("Version", draft.software.version, run.software.version);
  compare("Time zone", draft.timeZone, run.clock.timeZone || UNKNOWN_TIME_ZONE);
  if (draft.comment) compare("Comment", draft.comment, run.comment);
  for (const [id, text] of Object.entries(draft.deviceComments)) {
    const shared = run.devices.find(d => d.id === id)?.comment;
    if (text && !shared?.includes(text)) compare(id + " comment", text, shared);
  }
  for (const [id, value] of Object.entries(draft.manualStatuses || {}))
    compare(id + " result", value, run.devices.find(d => d.id === id)?.manualStatus ?? null);
  const canonical = value => JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  for (const [key, note] of Object.entries(draft.instrumentNotes || {}))
    compare("Instrument note " + key, note, run.instrumentNotes?.[key] ?? "");
  for (const [id, report] of Object.entries(draft.valveReports || {}))
    compare(id + " valve table", canonical(report), canonical(run.devices.find(d => d.id === id)?.valveReport || {}));
  const data = applyTestEventEdits(run, draft.eventEdits);
  const additions = [];
  if (draft.graphTools && (draft.graphTools.graphs.length || draft.graphTools.deviceNames.length)) {
    const tools = data.graphTools ??= emptyGraphTools();
    for (const alias of draft.graphTools.deviceNames) {
      const existing = tools.deviceNames.find(item => item.deviceId === alias.deviceId);
      if (existing) compare(alias.deviceId, alias.name, existing.name);
      else { tools.deviceNames.push(alias); additions.push(alias.deviceId + " display name: " + alias.name); }
    }
    for (const graph of draft.graphTools.graphs) {
      const { deviceId, graphKey } = graph;
      let shared = tools.graphs.find(g => g.deviceId === deviceId && g.graphKey === graphKey);
      if (!shared) {
        shared = { deviceId, graphKey, measurements: [] };
        tools.graphs.push(shared);
      }
      for (const key of ["style", "name"]) if (graph[key] && graph[key] !== shared[key]) {
        if (shared[key]) compare(deviceId + " graph " + key, graph[key], shared[key]);
        else { shared[key] = graph[key]; additions.push(deviceId + " graph " + key + ": " + graph[key]); }
      }
      const describe = (record, measurement) => {
        if (!measurement) return "missing";
        const result = resolveGraphMeasurement(record, measurement);
        if (result.status !== "resolved") return result.reason;
        const endpoint = point => point.detail + " at " + new Date(point.timeMs).toISOString().slice(11, 23)
          + (point.value == null ? "" : " (" + point.value + ")");
        return result.value + " " + result.unit + " from " + endpoint(result.start) + " to " + endpoint(result.end);
      };
      const definition = ({ id, ...fields }) => canonical(fields);
      const remaining = [...(shared.measurements || [])];
      for (const measurement of graph.measurements || []) {
        const index = remaining.findIndex(m => definition(m) === definition(measurement));
        if (index >= 0) { remaining.splice(index, 1); continue; }
        const other = remaining.find(m => m.id === measurement.id) || remaining.find(m => m.name === measurement.name);
        differences.push(deviceId + " " + measurement.name + " (local: " + describe(data, measurement)
          + ", shared: " + describe(run, other) + ")");
      }
    }
    assertGraphTools(tools);
  }
  let pending = additions.length;
  const changes = draft.eventEdits.map(edit => {
    const channel = run.devices.find(d => d.id === edit.deviceId).channels.find(c => c.id === edit.channelId);
    const series = channel.series[edit.seriesIndex];
    const point = series.points[edit.pointIndex];
    if (typeof point.excluded === "boolean" && point.excluded !== edit.excluded)
      throw new Error("A shared event has a conflicting removal or restoration. The local draft is unchanged.");
    const saved = point.excluded === edit.excluded;
    if (!saved) pending += 1;
    return (saved ? "Already saved · " : "") + (edit.excluded ? "Remove " : "Restore ") + series.name + " · source row " + point.sourceRow
      + " · " + point.time + " · " + point.rawValue;
  });
  changes.push(...additions);
  if (differences.length)
    throw new Error("Local details differ from the shared run. " + differences.join(" · ") + ". Event review: " + changes.join(" / "));
  let calculationCount = 0;
  for (const graph of run.graphTools?.graphs || []) for (const measurement of graph.measurements || []) {
    const before = resolveGraphMeasurement(run, measurement);
    const after = resolveGraphMeasurement(data, measurement);
    if (before.status !== "resolved" || after.status !== "resolved"
      || before.start.pointIndex !== after.start.pointIndex || before.end.pointIndex !== after.end.pointIndex
      || before.start.timeMs !== after.start.timeMs || before.end.timeMs !== after.end.timeMs)
      throw new Error("The edits conflict with " + measurement.name + " on " + graph.deviceId + ". Neither version was changed.");
    calculationCount += 1;
  }
  return { data, changes, pending, count: calculationCount };
}

export default function TestReportsPanel(props) {
  const scope = testCommentDraftScope(props.storageScope, props.inspector?.id, props.project.walkdownId);
  return <ScopedTestReportsPanel key={scope || "unscoped"} {...props} cacheScope={scope} />;
}

function ScopedTestReportsPanel({
  project, runs = [], inspector, readOnly = false, checkerRequired = false, pending = false, exportProgress = "",
  onSave, onDelete, onExport, onPreview, onReview, onDirtyChange,
  getPhotoUrl, onAddSetupPhoto, onUpdateSetupPhoto, onRemoveSetupPhoto, onReorderSetupPhotos, cacheScope, storageScope,
  timeRangeChanges = {}, onTimeRangeChange, graphOrderChanges = {}, onGraphOrderChange,
}) {
  const timeZoneId = useId();
  const computerTimeZone = getLocalTimeZone();
  function recover(records) {
    const cached = records.find(item => item.revision === project.revision) || records[0];
    if (!cached) return null;
    const run = runs.find(item => item.id === cached.id && item.runVersion === cached.runVersion);
    let data = null, eventReplayError = "";
    try { if (run && !cached.requiresFiles) data = applyTestEventEdits(run, cached.eventEdits || []); }
    catch (failure) { eventReplayError = failure.message; }
    return { ...cached, walkdownId: project.walkdownId, recovered: true,
      timeZone: cached.timeZone?.trim() ? cached.timeZone : UNKNOWN_TIME_ZONE,
      graphTools: cached.graphTools ?? run?.graphTools,
      manualStatuses: cached.manualStatuses ?? manualStatusesFrom(run),
      instrumentNotes: cached.instrumentNotes ?? run?.instrumentNotes ?? {},
      valveReports: cached.valveReports ?? valveReportsFrom(run),
      eventEdits: cached.eventEdits || [], eventReplayError,
      reselectSources: cached.requiresFiles ? cached.sources : null,
      data };
  }
  const [recovery] = useState(() => readTestCommentDrafts(cacheScope));
  const [draft, setDraft] = useState(() => recover(recovery.drafts));
  const timeZoneOptions = useMemo(() => draft ? getTimeZoneOptions(draft.timeZone, computerTimeZone) : [],
    [draft?.timeZone, computerTimeZone]);
  const draftRef = useRef(draft);
  const [selectedId, setSelectedId] = useState(() => draft?.id || readTestSelection(cacheScope));
  const [cacheError, setCacheError] = useState(recovery.error);
  const [files, setFiles] = useState([]);
  const [assignments, setAssignments] = useState({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [setupDirty, setSetupDirty] = useState(false);
  const [graphEditors, setGraphEditors] = useState({});
  const graphEditorDirty = Object.keys(graphEditors).length > 0;
  const changeGraphEditorDirty = useCallback((key, dirty) => {
    setGraphEditors(previous => {
      if (Boolean(previous[key]) === Boolean(dirty)) return previous;
      if (dirty) return { ...previous, [key]: true };
      const next = { ...previous }; delete next[key]; return next;
    });
  }, []);
  const busyRef = useRef(false);
  const parseRef = useRef(0);
  const access = useRef(null);
  access.current = { readOnly, revision: project.revision, walkdownId: project.walkdownId };
  const selectedRun = runs.find(run => run.id === selectedId) || runs[0];
  const draftRun = runs.find(run => run.id === draft?.id);
  const stale = draft && (draft.eventReplayError || draft.revision !== project.revision || draft.walkdownId !== project.walkdownId
    || (draft.runVersion !== null && (!draftRun || draftRun.runVersion !== draft.runVersion
      || !(inspector?.isAdmin || inspector?.id === draftRun.createdBy))));
  const blocked = pending || Boolean(busy);
  const canEdit = run => !readOnly && Boolean(inspector?.id && (inspector.isAdmin || inspector.id === run.createdBy));
  const confirmsRun = run => confirmDelete?.id === run.id && confirmDelete.revision === project.revision
    && confirmDelete.walkdownId === project.walkdownId && confirmDelete.runVersion === run.runVersion;
  useEffect(() => { onDirtyChange?.(Boolean(draft) || setupDirty || graphEditorDirty); }, [draft, setupDirty, graphEditorDirty, onDirtyChange]);
  useEffect(() => () => { ++parseRef.current; onDirtyChange?.(false); }, [onDirtyChange]);
  useEffect(() => { setConfirmDelete(null); }, [readOnly, project.revision, project.walkdownId, selectedRun?.id, selectedRun?.runVersion]);
  useEffect(() => {
    if (!draft && !setupDirty && !graphEditorDirty) return;
    const preventDiscard = event => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", preventDiscard);
    return () => window.removeEventListener("beforeunload", preventDiscard);
  }, [Boolean(draft), setupDirty, graphEditorDirty]);

  function draftFrom(run) {
    const eventEdits = [];
    for (const device of run?.devices || []) for (const channel of device.channels || [])
      (channel.series || []).forEach((series, seriesIndex) => (series.points || []).forEach((point, pointIndex) => {
        if (typeof point.excluded === "boolean") eventEdits.push(createTestEventEdit(run,
          { deviceId: device.id, channelId: channel.id, seriesIndex, pointIndex }, point.excluded));
      }));
    return {
      revision: project.revision, walkdownId: project.walkdownId,
      id: run?.id || crypto.randomUUID(), runVersion: run?.runVersion ?? null,
      name: run?.name || "Control box I/O test", software: { ...(run?.software || EMPTY_SOFTWARE) },
      timeZone: run
        ? (run.clock?.timeZone?.trim() ? run.clock.timeZone : UNKNOWN_TIME_ZONE)
        : getLocalTimeZone() || UNKNOWN_TIME_ZONE,
      comment: run?.comment || "",
      graphTools: run?.graphTools === undefined ? undefined : structuredClone(run.graphTools),
      manualStatuses: manualStatusesFrom(run),
      instrumentNotes: run?.instrumentNotes ?? {},
      valveReports: valveReportsFrom(run),
      deviceComments: Object.fromEntries((run?.devices || []).map(device => [device.id, device.comment || ""])),
      deviceNames: Object.fromEntries((run?.devices || []).map(device => [device.id, device.name])),
      sources: (run?.sources || []).map(({ name, sha256 }) => ({ name, sha256 })),
      requiresFiles: !run,
      eventEdits,
      data: run ? structuredClone(run) : null,
    };
  }
  function updateDraft(update) {
    const next = typeof update === "function" ? update(draftRef.current) : update;
    draftRef.current = next;
    setDraft(next);
    if (next) setCacheError(writeTestCommentDraft(cacheScope, next));
  }
  function finishDraft() {
    const warning = removeTestCommentDraft(cacheScope, draftRef.current);
    const remaining = readTestCommentDrafts(cacheScope);
    const next = recover(remaining.drafts.filter(item => item.id !== draftRef.current.id || item.revision !== draftRef.current.revision));
    draftRef.current = next;
    setDraft(next); setFiles([]); setAssignments({});
    if (next) setSelectedId(next.id);
    setCacheError(warning || remaining.error);
  }
  function begin(run = null) {
    if (readOnly || blocked || setupDirty || graphEditorDirty || draft || (run && !canEdit(run))) return;
    setError(""); setFiles([]); setAssignments({}); setConfirmDelete(null);
    updateDraft(draftFrom(run));
  }
  function changeComment(deviceId, value) {
    if (readOnly || stale || blocked || setupDirty || busyRef.current || (!draft && (!selectedRun || !canEdit(selectedRun)))) return;
    setConfirmDelete(null);
    updateDraft(previous => {
      const next = previous || draftFrom(selectedRun);
      return deviceId === null ? { ...next, comment: value }
        : { ...next, deviceComments: { ...next.deviceComments, [deviceId]: value } };
    });
  }
  function changeManualStatus(deviceId, status) {
    if (readOnly || checkerRequired || project.status !== "draft" || stale || blocked || setupDirty || graphEditorDirty || busyRef.current
      || (!draft && (!selectedRun || !canEdit(selectedRun))) || (status !== null && !isManualTestStatus(status))) return;
    const previous = draftRef.current;
    const device = (previous?.data || selectedRun)?.devices?.find(item => item.id === deviceId);
    if (!device) return;
    const current = Object.hasOwn(previous?.manualStatuses || {}, deviceId) ? previous.manualStatuses[deviceId] : device.manualStatus ?? null;
    if (current === status) return;
    const next = previous || draftFrom(selectedRun);
    updateDraft({ ...next, manualStatuses: { ...next.manualStatuses, [deviceId]: status } });
    setConfirmDelete(null); setError("");
  }
  function changeInstrumentNote(key, value) {
    if (readOnly || checkerRequired || project.status !== "draft" || stale || blocked || setupDirty || graphEditorDirty || busyRef.current
      || (!draft && (!selectedRun || !canEdit(selectedRun)))) return;
    const next = draftRef.current || draftFrom(selectedRun);
    updateDraft({ ...next, instrumentNotes: { ...next.instrumentNotes, [key]: value } });
    setConfirmDelete(null);
  }
  function changeValveField(id, key, value) {
    if (readOnly || checkerRequired || project.status !== "draft" || stale || blocked || setupDirty || graphEditorDirty || busyRef.current
      || (!draft && (!selectedRun || !canEdit(selectedRun)))) return;
    const next = draftRef.current || draftFrom(selectedRun);
    if (!next.data?.devices.some(device => device.id === id)) return;
    const row = { ...next.valveReports[id] };
    if (value === undefined) delete row[key];
    else row[key] = value;
    updateDraft({ ...next, valveReports: { ...next.valveReports, [id]: row } });
    setConfirmDelete(null); setError("");
  }
  function changeEventExclusion(deviceId, channelId, seriesIndex, pointIndex, excluded) {
    if (readOnly || stale || blocked || setupDirty || busyRef.current || (!draft && (!selectedRun || !canEdit(selectedRun)))) return;
    try {
      const next = draftRef.current || draftFrom(selectedRun);
      if (!next.data) return;
      const edit = createTestEventEdit(next.data, { deviceId, channelId, seriesIndex, pointIndex }, excluded);
      const eventEdits = setTestEventEdit(next.eventEdits || [], edit);
      updateDraft({ ...next, eventEdits, data: applyTestEventEdits(next.data, [edit]) });
      setConfirmDelete(null); setError("");
    } catch (failure) { setError(failure.message); }
  }
  function changeGraphTools(update) {
    if (readOnly || stale || blocked || setupDirty || busyRef.current || (!draft && (!selectedRun || !canEdit(selectedRun))))
      throw new Error("Graph tools cannot be changed in this report right now. Your editor is retained.");
    const next = draftRef.current || draftFrom(selectedRun);
    const current = next.graphTools || emptyGraphTools();
    const graphTools = assertGraphTools(update(current));
    if (JSON.stringify(graphTools) === JSON.stringify(current)) return;
    updateDraft({ ...next, graphTools: structuredClone(graphTools) });
    setConfirmDelete(null); setError("");
  }
  const [merge, setMerge] = useState(null);
  const canMerge = draft?.recovered && !draft.requiresFiles && draft.eventEdits?.length > 0
    && draft.revision === project.revision && draft.walkdownId === project.walkdownId
    && draft.runVersion != null && draftRun && draft.runVersion < draftRun.runVersion && canEdit(draftRun);
  const reviewed = canMerge && merge?.draft === draft && merge.version === draftRun.runVersion;
  function reviewMerge() {
    setError("");
    try {
      setMerge({ ...previewEventMerge(draftRun, draft), draft, version: draftRun.runVersion });
    } catch (failure) { setError(failure.message); }
  }
  async function saveMerge() {
    if (!reviewed || blocked || busyRef.current || graphEditorDirty) return;
    const cached = readTestCommentDrafts(cacheScope).drafts.find(d => d.id === draft.id && d.revision === draft.revision);
    if (!cached || cached.updatedAt !== draft.updatedAt) {
      setError("The local draft changed. Reopen the report and review it again.");
      return;
    }
    if (!merge.pending) { setMerge(null); finishDraft(); setError(""); return; }
    busyRef.current = true; setBusy("merge"); setError("");
    try {
      await onSave(merge.data, draft.revision);
      setMerge(null);
      const latest = readTestCommentDrafts(cacheScope).drafts.find(d => d.id === draft.id && d.revision === draft.revision);
      if (latest?.updatedAt === draft.updatedAt) finishDraft();
      else setError("Saved the merge. A newer local draft was retained. Reopen the report to review it.");
    } catch (failure) { setError(failure.message); }
    finally { busyRef.current = false; setBusy(""); }
  }
  function discard() {
    if (busyRef.current || graphEditorDirty) return;
    ++parseRef.current; finishDraft(); setError("");
  }
  async function parseFiles(incoming = files, stationAssignments = assignments) {
    if (!draft || busyRef.current || readOnly || stale || graphEditorDirty) return;
    if (!incoming.length) { setError("Choose the CSV results, event logs, and parameter files for one test run."); return; }
    const run = ++parseRef.current;
    busyRef.current = true; setBusy("parse"); setError("");
    try {
      const parsed = await parsePronetaFiles(incoming, {
        name: draft.name, softwareName: draft.software.name, softwareVersion: draft.software.version,
        timeZone: draft.timeZone, stationAssignments,
      });
      if (draft.reselectSources?.length) {
        if (sourceHashes(parsed.sources) !== sourceHashes(draft.reselectSources))
          throw new Error("These files do not match the recovered import. Reselect the original files to keep these comments with their test evidence.");
      }
      const data = applyTestEventEdits(parsed, draft.eventEdits || []);
      if (run === parseRef.current) updateDraft(previous => previous && ({ ...previous, data, reselectSources: null, eventReplayError: "",
        instrumentNotes: sourceHashes(previous.sources) === sourceHashes(parsed.sources) ? previous.instrumentNotes : {},
        valveReports: sourceHashes(previous.sources) === sourceHashes(parsed.sources) ? previous.valveReports : {},
        valveReportsReset: previous.valveReportsReset || (sourceHashes(previous.sources) !== sourceHashes(parsed.sources)
          && Object.values(previous.valveReports).some(row => Object.keys(row).length > 0)),
        manualStatuses: sourceHashes(previous.sources) === sourceHashes(parsed.sources) ? previous.manualStatuses : {},
        manualStatusesReset: previous.manualStatusesReset || (sourceHashes(previous.sources) !== sourceHashes(parsed.sources)
          && Object.values(previous.manualStatuses || {}).some(isManualTestStatus)),
        sources: parsed.sources.map(({ name, sha256 }) => ({ name, sha256 })),
        deviceNames: { ...previous.deviceNames, ...Object.fromEntries(parsed.devices.map(device => [device.id, device.name])) } }));
    } catch (e) {
      if (run === parseRef.current) { setError(e.message); updateDraft(previous => previous && ({ ...previous, data: null })); }
    } finally {
      if (run === parseRef.current) { busyRef.current = false; setBusy(""); }
    }
  }
  async function chooseFiles(event) {
    if (readOnly || stale || blocked || graphEditorDirty) return;
    const chosen = Array.from(event.target.files || []); event.target.value = "";
    if (!chosen.length) return;
    updateDraft(previous => previous && ({ ...previous, requiresFiles: true }));
    setFiles(chosen); setAssignments({});
    await parseFiles(chosen, {});
  }
  async function save() {
    if (!draft?.data || blocked || busyRef.current || readOnly || stale || graphEditorDirty) return;
    if (!draft.name.trim() || !draft.software.name.trim() || !draft.software.version.trim()) {
      setError("Enter the test run name, software name, and software version before saving."); return;
    }
    const payload = { ...preview, id: draft.id, runVersion: draft.runVersion,
      name: draft.name.trim(), software: { name: draft.software.name.trim(), version: draft.software.version.trim() },
      clock: { ...draft.data.clock, timeZone: draft.timeZone?.trim() ? draft.timeZone : UNKNOWN_TIME_ZONE },
    };
    busyRef.current = true; setBusy("save"); setError("");
    try {
      if (access.current.readOnly || access.current.revision !== draft.revision || access.current.walkdownId !== draft.walkdownId)
        throw new Error("This draft belongs to an earlier revision. Discard it and reopen the current report.");
      assertValveReports(payload.devices);
      const saved = await onSave(payload, draft.revision);
      const savedId = saved?.id || draft.id;
      setSelectedId(savedId);
      if (runs.some(run => run.id !== savedId)) rememberTestSelection(cacheScope, savedId);
      finishDraft();
    } catch (e) { setError(e.message); }
    finally { busyRef.current = false; setBusy(""); }
  }
  async function replaceReadings(data) {
    if (draftRef.current || blocked || busyRef.current || graphEditorDirty || setupDirty || !selectedRun
      || !canEdit(selectedRun) || selectedRun.id !== data.id || selectedRun.runVersion !== data.runVersion) return;
    busyRef.current = true; setBusy("replace"); setError("");
    try { await onSave(data, project.revision); }
    catch (e) { setError(e.message); }
    finally { busyRef.current = false; setBusy(""); }
  }
  async function remove(run) {
    if (!canEdit(run) || blocked || setupDirty || graphEditorDirty || busyRef.current || !confirmsRun(run)) return;
    busyRef.current = true; setBusy("delete"); setError("");
    try { await onDelete(run, project.revision); setConfirmDelete(null); }
    catch (e) { setError(e.message); }
    finally { busyRef.current = false; setBusy(""); }
  }
  const preview = draft ? (draft.data ? { ...draft.data, name: draft.name, software: draft.software,
    comment: draft.comment,
    ...(Object.keys(draft.instrumentNotes).length ? { instrumentNotes: draft.instrumentNotes } : {}),
    ...(draft.graphTools === undefined ? {} : { graphTools: draft.graphTools }),
    devices: draft.data.devices.map(device => {
      const next = { ...device,
        comment: Object.hasOwn(draft.deviceComments, device.id) ? draft.deviceComments[device.id] : device.comment ?? "" };
      if (Object.hasOwn(draft.valveReports, device.id)) {
        const row = draft.valveReports[device.id];
        if (Object.keys(row).length) next.valveReport = row;
        else delete next.valveReport;
      }
      if (Object.hasOwn(draft.manualStatuses || {}, device.id)) {
        if (draft.manualStatuses[device.id] === null) delete next.manualStatus;
        else next.manualStatus = draft.manualStatuses[device.id];
      }
      return next;
    }),
    clock: { ...draft.data.clock, timeZone: draft.timeZone } } : null) : selectedRun;
  const canComment = draft ? !readOnly && !stale : selectedRun && canEdit(selectedRun);
  const rangeScope = testTimeRangeScope(storageScope, inspector?.id, draft?.walkdownId || project.walkdownId, draft?.revision || project.revision);
  const orderScope = testGraphOrderScope(storageScope, inspector?.id, draft?.walkdownId || project.walkdownId, draft?.revision || project.revision);
  const previewRunId = preview?.id || draft?.id;
  const previewButton = onPreview && preview && (!draft || project.status === "draft") && (
    <button type="button" className="button secondary"
      disabled={blocked || Boolean(stale) || graphEditorDirty || !previewRunId || !["draft", "closed"].includes(project.status)}
      onClick={() => onPreview(previewRunId, draft ? { ...preview, id: previewRunId } : null)}>
      <Icon name="report" />Preview test PDF
    </button>
  );
  const graphEditorScope = JSON.stringify([project.walkdownId, draft?.revision || project.revision, previewRunId, draft?.runVersion ?? preview?.runVersion ?? null]);
  return <section className="test-reports" aria-label="I/O test reports">
    <div className="card test-intro">
      <div><span className="eyebrow">SOFTWARE TEST EVIDENCE</span><h2>I/O test reports</h2>
        <p>Import the CSV results, event logs, and .mpr parameter files from one run together.</p></div>
      {!readOnly && !draft && <button className="button primary" type="button" onClick={() => begin()} disabled={blocked || setupDirty || graphEditorDirty}><Icon name="upload" />Import test run</button>}
      <button type="button" className="button secondary" onClick={onReview}>Revision {revisionNumber(project)} · {project.status === "closed" ? "Approved & closed" : "Review & approve"}</button>
    </div>
    {exportProgress && <p className="test-export-progress" role="status"><span className="spinner" />{exportProgress}</p>}
    {error && <p className="message error" role="alert">{importLabel(error)}</p>}
    {cacheError && <p className="message error" role="alert">{cacheError}</p>}
    {graphEditorDirty && <p className="test-graph-editor-notice" role="status">Apply or cancel the open graph name or calculation editor before saving or switching devices. Keep this tab open until the editor is applied; applied changes are saved with Save test run.</p>}
    {draft && <section className="card test-import-form" aria-label="Import test run">
      <h3>{draft.runVersion ? "Edit test run" : "Import a test run"}</h3>
      {draft.recovered && <p role="status">Recovered pending {draft.eventEdits?.length ? "comments and event edits" : "comments"}{Object.keys(draft.manualStatuses || {}).length > 0 && " and device results"} for {runLabel(draft.name) || "this test run"}, revision {revisionNumber(project, draft.revision)}. They remain unsaved until Save test run.</p>}
      {draft.valveReportsReset && <p role="status">Source files changed. Review the new valve readings and reapply any manual values and notes.</p>}
      {draft.manualStatusesReset && <p role="status">Manual device results were cleared because the source files changed. Review the new readings and select the results again.</p>}
      {draft.eventReplayError && <p className="field-error" role="alert">{draft.eventReplayError}</p>}
      {(readOnly || stale) && <p className="field-error" role="alert">{checkerRequired && !stale
        ? "Save Checked by to resume this test run. Your pending changes are retained and will be available after the name is saved."
        : canMerge ? "The shared test run has changed. Review the recovered event edits before saving."
        : "This revision or test run was closed or changed. Your local preview is retained for review and copying. Discard this draft and reopen the current run before saving."}</p>}
      {canMerge && <section aria-label="Event recovery">
        {!reviewed ? <button type="button" className="button secondary" disabled={blocked} onClick={reviewMerge}>Preview event merge</button>
          : <>
            <p>{merge.pending ? "Apply pending edits to" : "All listed edits are already in"} saved version {merge.version}. Keep shared comments, device results and {merge.count} {merge.count === 1 ? "calculation" : "calculations"} with unchanged endpoints.</p>
            <ul>{merge.changes.map((change, i) => <li key={i}>{change}</li>)}</ul>
            <button type="button" className="button primary" disabled={blocked} onClick={saveMerge}>{merge.pending ? "Save merged test run" : "Use saved version and clear local draft"}</button>
            <button type="button" className="button secondary" disabled={blocked} onClick={() => setMerge(null)}>Cancel preview</button>
          </>}
      </section>}
      {draft.recovered && draft.requiresFiles && !draft.data && <p role="status">Reselect the original source files to restore this import before saving: {draft.sources.map(source => importLabel(source.name)).join(", ") || "the files for this test run"}.</p>}
      <fieldset disabled={blocked || readOnly || stale || graphEditorDirty}>
        <div className="test-metadata-grid">
          <label>Test run name<MetadataInput value={draft.name} format={runLabel} maxLength={160} onChange={event => updateDraft(previous => ({ ...previous, name: event.target.value }))} /></label>
          <label>Software name<MetadataInput value={draft.software.name} format={softwareLabel} maxLength={120} onChange={event => updateDraft(previous => ({ ...previous, software: { ...previous.software, name: event.target.value } }))} /></label>
          <label>Software version<MetadataInput value={draft.software.version} format={importLabel} placeholder="Version used for this test" maxLength={80} onChange={event => updateDraft(previous => ({ ...previous, software: { ...previous.software, version: event.target.value } }))} /></label>
          <div className="test-timezone-field">
            <label htmlFor={timeZoneId}>Source clock / timezone</label>
            <select id={timeZoneId} value={draft.timeZone} aria-describedby={`${timeZoneId}-help`}
              onChange={event => updateDraft(previous => ({ ...previous, timeZone: event.target.value }))}>
              {timeZoneOptions.map(zone => <option key={zone} value={zone}>
                {zone}{zone === computerTimeZone ? " (this computer)" : ""}
              </option>)}
            </select>
            <p id={`${timeZoneId}-help`} className="test-timezone-help">{computerTimeZone
              ? "New imports use this computer’s current UTC offset. Choose the offset used when the test was recorded."
              : "The local UTC offset could not be detected. Choose the offset used to record this test."}</p>
          </div>
        </div>
        <p className="test-muted">Use the software version you ran. Module firmware versions in the files are recorded separately. Times stay as recorded by the source computer.</p>
        <label className="test-file-choice">{draft.data ? "Replace source files" : "Source files"}<input type="file" multiple accept=".csv,.mpr,text/csv,application/xml,text/xml" onChange={chooseFiles} /></label>
        {files.length > 0 && <div className="test-file-list">
          <p>Station names are matched automatically. For renamed files, enter their station name below, then read the files again.</p>
          {files.map((file, index) => <label key={`${file.name}:${index}`}><span>{importLabel(file.name)}</span>
            <input aria-label={`Station for ${importLabel(file.name)}`} placeholder="Auto-detect station" value={assignments[file.name] || ""}
              onChange={event => { setAssignments(previous => ({ ...previous, [file.name]: event.target.value })); updateDraft(previous => ({ ...previous, data: null })); }} /></label>)}
          <button className="small-button" type="button" onClick={() => parseFiles()}>Read files again</button>
        </div>}
      </fieldset>
      <div className="test-import-actions">
        <button type="button" className="button secondary" disabled={Boolean(busy) || graphEditorDirty} onClick={discard}>Discard changes</button>
        {previewButton}
        <button type="button" className="button primary" disabled={!draft.data || blocked || readOnly || stale || graphEditorDirty} onClick={save}>
          {busy === "parse" ? "Reading files…" : busy === "save" ? "Saving…" : "Save test run"}
        </button>
        <small>Save the reviewed import, then add setup photos before approving the skid revision.</small>
      </div>
    </section>}
    {draft && !draft.data && <section className="card test-preview" aria-label="Recovered test comments">
      <TestComment title="Overall test run comment" value={draft.comment} disabled={blocked}
        onChange={canComment ? value => changeComment(null, value) : undefined} />
      {Object.entries(draft.deviceComments).map(([id, comment]) => <TestComment key={id}
        title={`Device comment for ${draft.deviceNames[id] || id}`} value={comment} disabled={blocked}
        onChange={canComment ? value => changeComment(id, value) : undefined} />)}
      {Object.entries(draft.instrumentNotes).map(([key, note]) =>
        <p key={key}>Instrument note {key} · {note || "Cleared"}</p>)}
      {Object.keys(draft.valveReports).length > 0 && <section className="test-recovered-results">
        <h4>Pending valve calibration and notes</h4>
        {Object.entries(draft.valveReports).map(([id, row]) => <p key={id}>{draft.deviceNames[id] || id} · {
          Object.entries(row).map(([key, value]) => VALVE_FIELDS[key].label + " — " + (value || "(cleared)")).join(" · ") || "Restore Auto"
        }</p>)}
      </section>}
      {Object.keys(draft.manualStatuses || {}).length > 0 && <section className="test-recovered-results" aria-label="Recovered device test results">
        <h4>Pending device results</h4>
        <ul>{Object.entries(draft.manualStatuses).map(([id, status]) => <li key={id}>
          {draft.deviceNames[id] || id}: {status === null ? "Use recorded result" : `${status} (manual)`}
        </li>)}</ul>
      </section>}
    </section>}
    {!draft && runs.length > 0 && <div className="test-run-toolbar">
      <label>Saved test run<select disabled={blocked || setupDirty || graphEditorDirty} value={selectedRun?.id || ""} onChange={event => {
        setSelectedId(event.target.value); rememberTestSelection(cacheScope, event.target.value); setConfirmDelete(null);
      }}>{runs.map(run => <option key={run.id} value={run.id}>{runLabel(run.name)}</option>)}</select></label>
      <div className="test-run-actions">
        {selectedRun && canEdit(selectedRun) && <>
          <button type="button" className="small-button" disabled={blocked || setupDirty || graphEditorDirty} onClick={() => begin(selectedRun)}>Edit run</button>
          {confirmsRun(selectedRun) ? <>
            <span>Remove from this draft?</span><button className="small-button" type="button" disabled={blocked} onClick={() => setConfirmDelete(null)}>Cancel</button>
            <button className="small-button test-remove" type="button" disabled={blocked || setupDirty || graphEditorDirty} onClick={() => remove(selectedRun)}>Confirm removal</button>
          </> : <button type="button" className="small-button test-remove" disabled={blocked || setupDirty || graphEditorDirty} onClick={() => setConfirmDelete({ id: selectedRun.id, runVersion: selectedRun.runVersion, revision: project.revision, walkdownId: project.walkdownId })}>Remove run</button>}
        </>}
        {previewButton}
        <button type="button" className="button primary" disabled={blocked || project.status !== "closed"} onClick={() => onExport(selectedRun?.id)}><Icon name="download" />Export test PDF</button>
      </div>
    </div>}
    {!draft && selectedRun && canEdit(selectedRun) && selectedRun.devices.some(d => getDeviceTestStatus(d) === "Not tested") &&
      <ContinuationImport key={JSON.stringify([project.walkdownId, project.revision, selectedRun.id, selectedRun.runVersion])}
        run={selectedRun} disabled={blocked || setupDirty || graphEditorDirty} save={replaceReadings} />}
    {!draft && selectedRun?.deviceReplacements?.length > 0 && <ContinuationHistory run={selectedRun} />}
    {!draft && selectedRun && <PhotoGallery key={`${selectedRun.id}:${project.revision}`}
      run={selectedRun} revision={project.revision} skidName={project.skidName} readOnly={!canEdit(selectedRun)} pending={blocked}
      getPhotoUrl={getPhotoUrl} onAddPhoto={onAddSetupPhoto} onUpdatePhoto={onUpdateSetupPhoto}
      onRemovePhoto={onRemoveSetupPhoto} onReorderPhotos={onReorderSetupPhotos} onDirtyChange={setSetupDirty} />}
    {preview && <section className="card test-preview"><header><h2>{runLabel(preview.name)}</h2><span>{draft ? "Unsaved preview" : `Revision ${revisionNumber(project)}`}</span></header>
      <TestRunDetail key={preview.id || draft?.id} run={preview} onCommentChange={canComment ? changeComment : undefined}
        closed={project.status === "closed"}
        onInstrumentNoteChange={canComment && !checkerRequired && project.status === "draft" ? changeInstrumentNote : undefined}
        onValveChange={canComment && !checkerRequired && project.status === "draft" ? changeValveField : undefined}
        onSaveRun={draft && canComment && !checkerRequired && project.status === "draft" ? save : undefined}
        onManualStatusChange={canComment && !checkerRequired && project.status === "draft" ? changeManualStatus : undefined}
        onEventExclusionChange={canComment ? changeEventExclusion : undefined}
        onGraphToolsChange={canComment ? changeGraphTools : undefined} graphEditorDirty={graphEditorDirty}
        graphEditorScope={graphEditorScope} onGraphEditorDirty={changeGraphEditorDirty}
        commentsDisabled={blocked || setupDirty} editingComments={Boolean(draft)} runId={previewRunId} timeRangeScope={rangeScope} selectionScope={cacheScope}
        rangeOverrides={timeRangeChanges[rangeScope]?.[previewRunId]} onTimeRangeChange={onTimeRangeChange}
        graphOrderScope={orderScope} orderOverrides={graphOrderChanges[orderScope]?.[previewRunId]} onGraphOrderChange={onGraphOrderChange} /></section>}
    {!preview && !draft && <div className="card test-empty"><Icon name="report" size={36} /><h3>No test runs in this revision</h3><p>{checkerRequired ? "Save Checked by to import a test run in this revision." : readOnly ? "Start a new revision to import a test run." : "Import the files for your test, review the devices and parameters, then save the run."}</p></div>}
  </section>;
}
