import React, { useState, useEffect, useRef } from "react";
import { parsePronetaFiles } from "./proneta-parser.js";
import { importLabel } from "./test-report-labels.js";
import { previewContinuation, retainedDigest } from "./test-continuation.js";

export function ContinuationImport({ run, disabled, save }) {
  const [review, setReview] = useState(null);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const paste = useRef(null);
  const filename = useRef(null);
  const windows = useRef(null);
  const bom = useRef(null);
  async function read(file) {
    if (reading || disabled || !file) return;
    setReview(null); setReading(true); setError("");
    try {
      const log = await parsePronetaFiles([file], { timeZone: run.clock.timeZone });
      const result = previewContinuation(run, log);
      const history = result.data.deviceReplacements.at(-1);
      const ids = history.devices.map(d => d.id);
      history.digest = await retainedDigest(run, ids);
      if (history.digest !== await retainedDigest(result.data, ids)) throw new Error("Unrelated device data changed.");
      history.kept = result.kept;
      history.count = run.devices.length - ids.length;
      setReview(result);
    } catch (e) { setError(e.message); }
    finally { setReading(false); }
  }
  return <details className="card test-import-form">
    <summary>Replace readings for Not tested devices</summary>
    <p>Match the device names in one continuation log. Review the list before saving. Passed and failed devices stay unchanged.</p>
    <fieldset disabled={disabled || reading}>
      <label className="test-file-choice">Continuation CSV<input type="file" accept=".csv,text/csv" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ""; read(file);
      }} /></label>
      <details onChange={() => setReview(null)}>
        <summary>Paste CSV instead</summary>
        <label>CSV filename<input ref={filename} maxLength={255} placeholder="Station-log.csv" /></label>
        <label>CSV contents<textarea ref={paste} rows={5} style={{width:"100%"}} /></label>
        <label><input ref={windows} type="checkbox" defaultChecked /> Use Windows line endings (CRLF)</label>
        <label><input ref={bom} type="checkbox" /> Include UTF-8 byte order mark</label>
        <button type="button" className="small-button" onClick={() => {
          const csv = (bom.current.checked ? "\uFEFF" : "") + paste.current.value.replace(/^\uFEFF/, "");
          read(new File([windows.current.checked ? csv.replace(/\n/g,"\r\n") : csv], filename.current.value.trim(), { type: "text/csv" }));
        }}>Preview pasted CSV</button>
      </details>
      {reading && <p role="status">Checking device names and calculations…</p>}
      {error && <p role="alert">{importLabel(error)}</p>}
      {review && <section aria-label="Replacement preview">
        <p>{importLabel(review.data.sources.at(-1).name)} · SHA-256 <code style={{overflowWrap:"anywhere"}}>{review.data.sources.at(-1).sha256}</code></p>
        <ul>{review.list.map(d => <li key={d.name}>{d.name} · {d.count} events</li>)}</ul>
        <p>Keep {run.devices.length - review.list.length} other devices and {review.kept} calculations unchanged.</p>
        <p>Archive the previous readings, comments and {review.archived} calculations for the listed devices. Their results remain Not tested.</p>
        <button type="button" className="button primary" onClick={() => save(review.data)}>Save {review.list.length} device replacements</button>
        <button type="button" className="small-button" onClick={() => setReview(null)}>Cancel replacement</button>
      </section>}
    </fieldset>
  </details>;
}

export function ContinuationHistory({ run }) {
  const [message, setMessage] = useState("");
  const last = run.deviceReplacements.at(-1);
  useEffect(() => {
    let active = true;
    retainedDigest(run, last.devices.map(d => d.id)).then(hash => {
      if (active) setMessage(hash === last.digest
        ? "Verified " + last.count + " unchanged devices and " + last.kept + " unchanged calculations."
        : "Other device data has changed since the replacement.");
    }).catch(() => { if (active) setMessage("Comparison unavailable."); });
    return () => { active = false; };
  }, [run, last]);
  return <details className="card"><summary>Device replacement history</summary>
    <p>{message}</p>
    {run.deviceReplacements.map((entry, i) => <section key={i}>
      <h4>{importLabel(entry.source)}</h4>
      <p>Earlier readings and comments from test run version {entry.version}</p>
      {entry.devices.map(d => <details key={d.id}><summary>{d.name} · previous data</summary>
        <p>{d.comment}</p>
        {d.channels.flatMap(c => c.series).map(s => <details key={s.id}><summary>{s.name} · {s.points.length} events</summary>
          {s.points.map((p,j) => <p key={j}>{p.time} · {p.rawValue} · row {p.sourceRow}</p>)}</details>)}
        {entry.graphs.filter(g => g.deviceId === d.id).flatMap(g => g.measurements || []).map(m =>
          <details key={m.id}><summary>{m.name}</summary><pre style={{whiteSpace:"pre-wrap"}}>{JSON.stringify(m,null,2)}</pre></details>)}
      </details>)}
    </section>)}
  </details>;
}
