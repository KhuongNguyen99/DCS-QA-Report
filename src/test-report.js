import { valveRows, isValvePositioner, isNotApplicable, applicableChannel, CURRENT_BAND } from "./valve-summary.js";
import { jsPDF } from "jspdf";
import { revisionNumber } from "./domain.js";
import { assertValveReports } from "./valve-edits.js";
import { reportDate, drawCover, drawReportFooter, fitImageInBox, loadReportLogo, printableText, reportSignatories } from "./report.js";
import { buildTestChart, formatSourceTime, formatTestValue, isTestTimeRange, isDigitalOutputChannel, isEventExcluded } from "./test-chart.js";
import { isGraphOrder, orderDeviceGraphs } from "./test-graph-order.js";
import { assertGraphTools, getDeviceDisplayName, runGraphEntries, resolveGraphMeasurement } from "./test-graph-tools.js";
import { buildAnnotatedTestChart, deviceCalculationTimeRange, formatGraphMeasurementResult } from "./test-graph-annotations.js";
import { testCommentBlocks } from "./test-comment-format.js";
import { summarizeTestSettings } from "./test-settings-summary.js";
import { assertManualTestStatuses, getDeviceTestStatus, hasManualTestStatus } from "./test-device-results.js";
import { importLabel, pdfRunLabels, softwareLabel } from "./test-report-labels.js";

const PAGE = { width: 792, height: 612, margin: 43.2, bottom: 548 };
const WIDTH = PAGE.width - PAGE.margin * 2;
const COLOR = {
  trigger: [180, 78, 13], ink: [30, 43, 54], muted: [83, 101, 116], line: [213, 222, 229],
  fill: [242, 246, 248], blue: [24, 108, 161], green: [31, 105, 57], red: [170, 49, 43],
};
const RESULT_LABELS = new Set(["Passed", "Failed", "Not tested", "Not applicable"]);
const MAX_SETUP_PHOTO_BYTES = 12 * 1024 * 1024;
const SETUP_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_COMMENT_LENGTH = 4000;

function validateReportComment(value, label) {
  if (value !== undefined && (typeof value !== "string" || Array.from(value).length > MAX_COMMENT_LENGTH || value.includes("\0")))
    throw new Error(`The saved ${label} must be text of at most 4,000 characters without NUL characters. Reload the approved revision.`);
}

function reportComment(writer, label, value) {
  if (!value?.trim()) return;
  writer.heading(label, 10, COLOR.blue);
  const blocks = testCommentBlocks(value);
  for (const { kind, lines } of blocks) {
    if (kind === "diagnostics") writer.diagnostics(lines);
    else {
      const text = blocks.length === 1 ? value : lines.join("\n").trim();
      if (text) writer.paragraph(text, { color: COLOR.blue });
    }
  }
}

function isRunDeviceMap(value) {
  return value !== null && typeof value === "object"
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validateSetupPhotos(run, project) {
  if (run.setupPhotos === undefined) return;
  if (!Array.isArray(run.setupPhotos) || run.setupPhotos.length > 30)
    throw new Error("The saved test setup photo list is invalid. Reload the approved revision.");
  const ids = new Set();
  for (const photo of run.setupPhotos) {
    if (!photo || typeof photo !== "object" || Array.isArray(photo)
      || typeof photo.id !== "string" || !photo.id.trim() || ids.has(photo.id)
      || typeof photo.name !== "string" || !photo.name.trim() || photo.name.length > 255
      || typeof photo.path !== "string" || !photo.path.trim() || photo.path.length > 2048
      || /^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(photo.path)
      || photo.path.includes("\\") || photo.path.split("/").some((part) => part === ".." || part === ".")
      || ![photo.width, photo.height].every((value) => Number.isInteger(value) && value > 0 && value <= 24000)
      || typeof photo.caption !== "string" || photo.caption.length > 1000)
      throw new Error("A saved setup photo has invalid metadata. Reload the approved revision.");
    if (photo.walkdownId !== project.walkdownId)
      throw new Error("The test setup contains a photo from another skid.");
    if (photo.testRunId !== run.id)
      throw new Error("The test setup contains a photo from another test run.");
    ids.add(photo.id);
  }
}

async function setupImageData(photo, backend) {
  const name = printableText(photo.name);
  let url;
  try { url = await backend.getPhotoUrl(photo); }
  catch (error) {
    throw new Error(`Could not access setup photo "${name}": ${error.message || String(error)}`, { cause: error });
  }
  if (typeof url !== "string" || !url.trim())
    throw new Error(`Could not access setup photo "${name}". Reload the report and try again.`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}. Reload the report and try again.`);
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!SETUP_IMAGE_TYPES.has(type)) throw new Error("The file must be a JPEG, PNG, or WebP image.");
    if (Number(response.headers.get("content-length")) > MAX_SETUP_PHOTO_BYTES)
      throw new Error("The image exceeds the 12 MB limit.");
    const reader = response.body?.getReader();
    let bytes;
    if (reader) {
      const chunks = [];
      let length = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > MAX_SETUP_PHOTO_BYTES) {
            await reader.cancel();
            throw new Error("The image exceeds the 12 MB limit.");
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    } else bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length) throw new Error("The image is empty.");
    if (bytes.length > MAX_SETUP_PHOTO_BYTES) throw new Error("The image exceeds the 12 MB limit.");
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32768)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    return `data:${type};base64,${btoa(binary)}`;
  } catch (error) {
    const detail = controller.signal.aborted ? "The image download timed out. Try exporting again." : error.message || String(error);
    throw new Error(`Could not load setup photo "${name}": ${detail}`, { cause: error });
  } finally { clearTimeout(timeout); controller.abort(); }
}

function textStyle(doc, size = 10, bold = false, color = COLOR.ink) {
  doc.setFont("NotoSans", bold ? "bold" : "normal");
  doc.setFontSize(size);
  doc.setTextColor(...color);
}

function paragraphLines(doc, value, width = WIDTH) {
  return printableText(value).split("\n").flatMap(line => doc.splitTextToSize(line || " ", width));
}

function resultLabel(value) {
  return RESULT_LABELS.has(value) ? value : "Not tested";
}

function resultColor(value) {
  return value === "Passed" ? COLOR.green : value === "Failed" ? COLOR.red : COLOR.ink;
}

function stationName(run, id) {
  return run.stations?.find((station) => station.id === id)?.name || "Unknown station";
}

function channelLabel(channel) {
  const value = channel.sourceChannel ?? channel.channel;
  if (value === undefined || value === null || value === "") return "Channel unspecified";
  return /^channel\b/i.test(String(value)) ? String(value) : `Channel ${value}`;
}

function dateLabel(date) {
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function rangeLabel(clock) {
  if (!Number.isFinite(clock?.startMs) || !Number.isFinite(clock?.endMs)) return "No dated event log imported";
  return `${formatSourceTime(clock.startMs, true)} to ${formatSourceTime(clock.endMs, true)}`;
}

function clockLabel(clock) {
  return clock?.basis === "absolute"
    ? "UTC"
    : clock?.timeZone || "Source clock (unspecified)";
}

async function reportFont(file) {
  const baseUrl = import.meta.env?.BASE_URL || "/";
  let response;
  try { response = await fetch(`${baseUrl}assets/${file}`); }
  catch (error) { throw new Error(`Could not load the report font: ${error.message || String(error)}`, { cause: error }); }
  if (!response.ok) throw new Error("Could not load the report font. Refresh the app and try again.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("The report font is empty.");
  let binary = "";
  for (let start = 0; start < bytes.length; start += 32768)
    binary += String.fromCharCode(...bytes.subarray(start, start + 32768));
  return btoa(binary);
}

// Keep the full plotted range, with evenly spaced, readable electrical units.
// A boundary between graduations still gets a grid line but no extra label.
function electricalTicks({ unit, domain: { min, max }, plot, yTicks }) {
  let step;
  if (/^mA$/i.test(unit) && min === 0 && max === 25) step = 5;
  else if (/^m?V$/i.test(unit) && min <= 0 && max > 0) {
    const target = (max - min) / 5;
    const scale = 10 ** Math.floor(Math.log10(target));
    step = [1, 2, 5, 10].map(n => n * scale).find(n => n >= target);
  }
  if (!step) return yTicks;
  const ticks = [];
  for (let i = Math.ceil(min / step); i <= Math.floor(max / step); i++) {
    const value = i * step;
    const y = plot.top + (max - value) / (max - min) * plot.height;
    ticks.push({ y, label: formatTestValue(value) });
  }
  for (const edge of [plot.top, plot.top + plot.height])
    if (!ticks.some(tick => Math.abs(tick.y - edge) < 0.5)) ticks.push({ y: edge });
  return ticks;
}

// Resolve the individual signals from the original valve tags, even when
// the inspector has renamed or rearranged graphs in the browser.
function valveTracks(charts) {
  const tag = value => String(value || "").trim().toUpperCase().replaceAll("_", "-");
  const valve = tag(charts[0]?.deviceName);
  if (!/^V-\d/.test(valve)) return [];
  const signals = new Map();
  for (const chart of charts) {
    for (const signal of [chart.series.name, chart.symbolicName].map(tag)) {
      if (signal !== valve && !signal.startsWith(valve + "-")) continue;
      const role = signal === valve ? "CMD" : signal.slice(valve.length + 1);
      if (!/^(?:CMD|FB|POS|(?:CLOSE|OPEN)(?:-FB)?)$/.test(role)) continue;
      if (!signals.has(role)) signals.set(role, chart);
      break;
    }
  }
  const dual = ["CLOSE", "OPEN"].every(side => signals.has(side) || signals.has(side + "-FB"));
  if (!dual && !(signals.has("FB") && signals.has("POS"))) return [];
  const order = dual ? ["CLOSE", "CLOSE-FB", "OPEN", "OPEN-FB", "POS"] : ["CMD", "FB", "POS"];
  return order.filter(role => signals.has(role)).map(role => ({ role, chart: signals.get(role) }));
}

// Match the resolved start to a visible feedback point by identity. This
// respects falling edges, selected points, exclusions and bounded triggers.
// Never move an off-screen trigger to the edge of a cropped diagram.
function feedbackTriggers(tracks) {
  const triggers = new Map();
  const matches = (track, ref) => track.chart.deviceId === ref.deviceId && track.chart.graphKey === ref.graphKey;
  for (const { role, measurements } of tracks) {
    for (const { result } of measurements) {
      const { start, end } = result;
      if (result.status !== "resolved") continue;
      if (role !== "POS" && !tracks.some(track => track.role === "POS" && matches(track, end))) continue;
      const source = tracks.find(track => track.role.endsWith("FB") && matches(track, start));
      const point = source?.geometry.points.find(p => p.pointIndex === start.pointIndex && p.timeMs === start.timeMs);
      if (!point) continue;
      if (!triggers.has(point.x)) triggers.set(point.x, new Set());
      triggers.get(point.x).add(source.top + point.y);
    }
  }
  return triggers;
}

/** A paginated writer: table rows and long notes may continue onto new pages. */
function reportWriter(doc, y) {
  let sectionTitle = "Test run details";
  let figureNumber = 0;
  function header() {
    textStyle(doc, 7.9, false, COLOR.muted);
    doc.text("Jeevy Fabrication", PAGE.margin, 16);
    doc.text("I/O test report", PAGE.width - PAGE.margin, 16, { align: "right" });
  }
  function page(title = sectionTitle, continuation = false) {
    doc.addPage("letter", "landscape");
    sectionTitle = title;
    header();
    y = 55;
    textStyle(doc, 20, true);
    const label = continuation ? `${title} (continued)` : title;
    for (const line of doc.splitTextToSize(printableText(label), WIDTH)) {
      doc.text(line, PAGE.margin, y);
      y += 24;
    }
    y += 4;
  }
  function ensure(height) {
    if (y + height > PAGE.bottom) page(sectionTitle, true);
  }
  function paragraph(value, { size = 9, bold = false, color = COLOR.ink, gap = 7, lineHeight = size * 1.45,
    left = PAGE.margin, width = WIDTH, align = "left" } = {}) {
    textStyle(doc, size, bold, color);
    const lines = paragraphLines(doc, value, width);
    for (const line of lines) {
      ensure(lineHeight);
      textStyle(doc, size, bold, color);
      doc.text(line, align === "center" ? left + width / 2 : left, y + size, { align });
      y += lineHeight;
    }
    y += gap;
  }
  function heading(value, size = 12, color = COLOR.ink) {
    ensure(size * 1.5 + 28);
    paragraph(value, { size, bold: true, color, gap: 7 });
  }
  function valveHeader(title, resultText, color, valve) {
    textStyle(doc, 20, true);
    if (doc.getTextWidth(printableText(title)) > WIDTH - 210) return false;
    // Use the same reviewed durations as the valve summary, including <1 s.
    const timings = [["Opening time", valve.opening], ["Closing time", valve.closing]];
    textStyle(doc, 13, true);
    if (timings.some(([, value]) => doc.getTextWidth(value) > 80)) return false;
    textStyle(doc, 9, true, color);
    doc.text(resultText, PAGE.margin, 71);
    doc.setDrawColor(...COLOR.line);
    doc.setLineWidth(0.6);
    const right = PAGE.width - PAGE.margin;
    timings.forEach(([label, value], index) => {
      const x = right - (2 - index) * 94;
      doc.line(x, 40, x, 70);
      textStyle(doc, 8, false, COLOR.muted);
      doc.text(label, x + 47, 48, { align: "center" });
      textStyle(doc, 13, true);
      doc.text(value, x + 47, 66, { align: "center" });
    });
    doc.line(PAGE.margin, 80, right, 80);
    y = 89;
    return true;
  }
  function diagnostics(labels) {
    const size = 9, lineHeight = 13, left = PAGE.margin + 14, gap = 7;
    textStyle(doc, size, true, COLOR.green);
    const labelWidth = WIDTH - (left - PAGE.margin) - gap - doc.getTextWidth("Passed");
    for (const label of labels) {
      textStyle(doc, size, false, COLOR.blue);
      const lines = paragraphLines(doc, label, labelWidth);
      for (const [index, line] of lines.entries()) {
        ensure(lineHeight);
        textStyle(doc, size, false, COLOR.blue);
        if (index === 0) doc.text("•", PAGE.margin + 4, y + size);
        doc.text(line, left, y + size);
        if (index === lines.length - 1) {
          const statusLeft = left + doc.getTextWidth(line) + gap;
          textStyle(doc, size, true, COLOR.green);
          doc.text("Passed", statusLeft, y + size);
        }
        y += lineHeight;
      }
    }
    y += gap;
  }
  function table(columns, rows, { compact = false, caption = "", reviewRows = false } = {}) {
    if (!rows.length) return;
    const size = 8.2;
    const lineHeight = 11.3;
    const padding = reviewRows || compact ? 3 : 6;
    const widths = columns.map((column) => column.width);
    const textX = (x, index) => x + (columns[index].align === "center" ? widths[index] / 2 : padding);
    const cellLines = (value, column) => {
      textStyle(doc, size);
      return printableText(value).split("\n")
        .flatMap((line) => doc.splitTextToSize(line || " ", widths[column] - padding * 2));
    };
    textStyle(doc, size, true);
    const headers = columns.map((column) => doc.splitTextToSize(printableText(column.label), column.width - padding * 2));
    const headerHeight = Math.max(...headers.map((lines) => lines.length)) * lineHeight + padding * 2;
    textStyle(doc, 9.5, true);
    const captionLines = caption ? doc.splitTextToSize(printableText(caption), WIDTH) : [];
    const captionHeight = captionLines.length ? captionLines.length * 13 + 3 : 0;
    function tableHeader() {
      ensure(captionHeight + headerHeight + lineHeight + padding * 2);
      if (captionLines.length) {
        textStyle(doc, 9.5, true);
        captionLines.forEach((line, index) => doc.text(line, PAGE.margin, y + 9.5 + index * 13));
        y += captionHeight;
      }
      doc.setFillColor(...COLOR.fill);
      doc.rect(PAGE.margin, y, WIDTH, headerHeight, "F");
      textStyle(doc, size, true, COLOR.muted);
      let x = PAGE.margin;
      headers.forEach((lines, index) => {
        lines.forEach((line, row) => doc.text(line, textX(x, index), y + padding + size + row * lineHeight, { align: columns[index].align || "left" }));
        x += widths[index];
      });
      y += headerHeight;
    }
    tableHeader();
    for (const [rowIndex, row] of rows.entries()) {
      const cells = row.map(cellLines);
      const totalLines = Math.max(1, ...cells.map((lines) => lines.length));
      const rowHeight = totalLines * lineHeight + padding * 2;
      // Move a normal row together. Oversized cells are split without losing text.
      if (y + rowHeight > PAGE.bottom && rowHeight < PAGE.bottom - 125 - headerHeight - captionHeight) {
        page(sectionTitle, true);
        tableHeader();
      }
      let offset = 0;
      while (offset < totalLines) {
        const available = Math.floor((PAGE.bottom - y - padding * 2) / lineHeight);
        if (available < 1) {
          page(sectionTitle, true);
          tableHeader();
          continue;
        }
        const count = Math.min(totalLines - offset, available);
        let x = PAGE.margin;
        const flagged = reviewRows && reviewRows[rowIndex];
        if (flagged) {
          doc.setFillColor(255, 239, 198);
          doc.rect(PAGE.margin, y, WIDTH, count * lineHeight + padding * 2, "F");
        }
        cells.forEach((lines, index) => {
          textStyle(doc, size, false, flagged && index === row.length - 1 ? [133, 61, 9] : resultColor(row[index]));
          lines.slice(offset, offset + count).forEach((line, lineIndex) =>
            doc.text(line, textX(x, index), y + padding + size + lineIndex * lineHeight, { align: columns[index].align || "left" }));
          x += widths[index];
        });
        y += count * lineHeight + padding * 2;
        doc.setDrawColor(...COLOR.line);
        doc.setLineWidth(0.4);
        doc.line(PAGE.margin, y, PAGE.width - PAGE.margin, y);
        offset += count;
        if (offset < totalLines) {
          page(sectionTitle, true);
          tableHeader();
        }
      }
    }
    y += 12;
  }
  function prepareChart(chart, clock, timeRange, deviceTimeRange, width, title, figure) {
    const { series, name, style, description, location, showInitialState, measurements } = chart;
    const compact = width < WIDTH;
    const annotationFontSize = compact ? 7.5 : 8.5;
    const padding = compact ? { left: 49, right: 24, top: 8, bottom: 31 }
      : { left: 57, right: 25, top: 20, bottom: 45 };
    textStyle(doc, annotationFontSize, true);
    const geometry = buildAnnotatedTestChart(series, clock, {
      width, height: compact ? 142 : 201, padding,
      tickCount: width < 250 ? 3 : compact ? 4 : 5,
      timeRange, deviceTimeRange, showInitialState, style, measurements,
      annotationFontSize, annotationLineHeight: compact ? 10.5 : 12,
      measureAnnotationText: value => doc.getTextWidth(printableText(value)),
    });
    const source = series.name && name !== series.name ? " | Tag: " + series.name : "";
    const separator = width < 250 ? "\n" : " ";
    const legend = "Figure " + figure + ". " + description + "." + separator + location + source;
    const titleStyle = { size: 10, bold: true, gap: 3, lineHeight: 14.5 };
    const legendStyle = { size: 8, color: COLOR.muted, gap: 10, lineHeight: 11 };
    const heightFor = (value, style) => {
      textStyle(doc, style.size, style.bold);
      return paragraphLines(doc, value, width).length * style.lineHeight + style.gap;
    };
    const above = (title ? heightFor(title, titleStyle) : 0) + geometry.plot.top;
    const below = geometry.height - geometry.plot.top + heightFor(legend, legendStyle);
    return { above, below, draw(left, plotTop) {
      if (title) paragraph(title, { ...titleStyle, left, width, align: "center" });
      // Center the plot itself, allowing for the extra space on the unit side.
      const origin = plotTop - geometry.plot.top;
      drawChart(doc, geometry, left - (padding.left - padding.right) / 2, origin, compact);
      y = origin + geometry.height;
      paragraph(legend, { ...legendStyle, left, width, align: "center" });
    } };
  }
  function timingDiagram(signals, clock, timeRange, deviceTimeRange, capacity) {
    const labelWidth = 132, left = PAGE.margin + labelWidth, gap = 13;
    const padding = { left: 46, right: 23, top: 0, bottom: 0 };
    const dense = signals.length > 3;
    const tracks = signals.map(({ chart, role }) => {
      const labels = [];
      function add(text, size, bold = false) {
        textStyle(doc, size, bold);
        for (const line of paragraphLines(doc, text, labelWidth - 6))
          labels.push({ line, size, bold, height: size + 3 });
      }
      add(chart.name, 10, true);
      if (chart.series.name && chart.name !== chart.series.name) add("Tag: " + chart.series.name, 7.5);
      add(chart.description, 8);
      add(chart.location, 7.5);
      const labelHeight = labels.reduce((sum, item) => sum + item.height, 0);
      const height = Math.max(labelHeight, role === "POS" ? (dense ? 86 : 121) : (dense ? 40 : 72));
      function plot(measurements) {
        textStyle(doc, 8, true);
        return buildAnnotatedTestChart(chart.series, clock, {
          width: WIDTH - labelWidth, height, padding, tickCount: 7, timeRange, deviceTimeRange,
          showInitialState: chart.showInitialState, style: chart.style, measurements,
          annotationFontSize: 8, annotationLineHeight: 11,
          measureAnnotationText: value => doc.getTextWidth(printableText(value)),
        });
      }
      return { chart, role, labels, labelHeight, height, plot, geometry: plot(chart.measurements) };
    });
    const headingHeight = 24;
    const axisHeight = tracks[0].geometry.xTicks.some(tick => tick.dateLabel) ? 37 : 28;
    const fixed = headingHeight + axisHeight + (tracks.length - 1) * gap
      + tracks.reduce((sum, track) => sum + track.height, 0);
    // Repeat the whole time axis for long sets of calculations. Extremely
    // long custom labels can still use the ordinary paginated graph writer.
    if (fixed > capacity) return false;
    const panels = [tracks.map(() => [])];
    let used = fixed;
    for (const [index, track] of tracks.entries()) {
      for (const [i, annotation] of track.geometry.annotations.entries()) {
        if (fixed + annotation.lane.height > capacity) return false;
        if (used + annotation.lane.height > capacity) {
          panels.push(tracks.map(() => []));
          used = fixed;
        }
        panels.at(-1)[index].push(track.chart.measurements[i]);
        used += annotation.lane.height;
      }
    }
    const figure = ++figureNumber;
    for (const [index, panel] of panels.entries()) {
      let offset = headingHeight;
      const rows = tracks.map((track, i) => {
        const geometry = panels.length === 1 ? track.geometry : track.plot(panel[i]);
        const top = offset;
        offset += geometry.height + gap;
        return { ...track, top, geometry, measurements: panel[i] };
      });
      const bottom = offset - gap;
      ensure(bottom + axisHeight);
      const triggers = feedbackTriggers(rows);
      textStyle(doc, 10, true);
      doc.text("Figure " + figure + ". Valve timing diagram" + (index ? " (continued)" : ""), PAGE.margin, y + 10);
      for (const row of rows) {
        const { geometry, top, labels, labelHeight } = row;
        let labelY = y + top + geometry.plot.top + (geometry.plot.height - labelHeight) / 2;
        for (const { line, size, bold, height } of labels) {
          textStyle(doc, size, bold, bold ? COLOR.ink : COLOR.muted);
          doc.text(line, PAGE.margin, labelY + size);
          labelY += height;
        }
        drawChart(doc, geometry, left, y + top, true, { timing: true, showTime: row === rows.at(-1) });
      }
      // Draw through every track, then put the dimension arrows and their
      // white-backed labels on top so a guide never obscures a duration.
      if (triggers.size) {
        const right = PAGE.width - PAGE.margin;
        textStyle(doc, 8.5, true, COLOR.trigger);
        const legend = "Feedback trigger";
        doc.text(legend, right, y + 10, { align: "right" });
        const key = right - doc.getTextWidth(legend) - 20;
        doc.setDrawColor(...COLOR.trigger);
        doc.setLineWidth(0.95);
        doc.setLineDashPattern([4, 2.5], 0);
        doc.line(key - 13, y + 7, key + 13, y + 7);
        for (const x of triggers.keys())
          doc.line(left + x, y + headingHeight - 3, left + x, y + bottom + 3);
        doc.setLineDashPattern([], 0);
        doc.setFillColor(255, 255, 255);
        doc.setLineWidth(1.4);
        doc.circle(key, y + 7, 2.5, "FD");
        for (const [x, markers] of triggers)
          for (const marker of markers) doc.circle(left + x, y + marker, 2.6, "FD");
      }
      for (const row of rows) drawAnnotations(row.geometry, left, y + row.top, triggers);
      y += bottom + axisHeight;
    }
    return true;
  }
  function chartGrid(charts, clock, timeRange, deviceTimeRange) {
    const gap = 18;
    textStyle(doc, 20, true);
    const pageTitleLines = doc.splitTextToSize(printableText(sectionTitle + " (continued)"), WIDTH).length;
    const capacity = PAGE.bottom - (55 + pageTitleLines * 24 + 4);
    const tracks = valveTracks(charts);
    const timed = tracks.length && timingDiagram(tracks, clock, timeRange, deviceTimeRange, capacity)
      ? tracks.map(track => track.chart) : [];
    const other = charts.filter(chart => !timed.includes(chart));
    const columns = other.length === 3 || other.length >= 5 ? 3 : other.length >= 2 ? 2 : 1;
    const width = (WIDTH - gap * (columns - 1)) / columns;
    for (let start = 0; start < other.length; start += columns) {
      const row = other.slice(start, start + columns);
      const prepare = (chart, subset, figure, continued = false) => {
        const title = continued ? chart.name + " (continued)"
          : charts.length > 1 || chart.name !== sectionTitle ? chart.name : "";
        return prepareChart({ ...chart, measurements: subset }, clock, timeRange, deviceTimeRange, width, title, figure);
      };
      // Share a plot baseline even when only one chart has duration arrows.
      // Reserve the tallest caption before splitting long annotation sets.
      const firstFigure = figureNumber + 1;
      figureNumber += row.length;
      const first = row.map((chart, i) => prepare(chart, [], firstFigure + i));
      const below = Math.max(...first.map(item => item.below));
      const panels = row.map((chart, index) => {
        if (!chart.measurements?.length) return [first[index]];
        const figure = firstFigure + index;
        const parts = [];
        let subset = [];
        for (const item of chart.measurements) {
          const candidate = [...subset, item];
          if (subset.length && prepare(chart, candidate, figure, parts.length > 0).above + below > capacity) {
            parts.push(prepare(chart, subset, figure, parts.length > 0));
            subset = [item];
          } else subset = candidate;
        }
        parts.push(prepare(chart, subset, figure, parts.length > 0));
        return parts;
      });
      for (let part = 0; part < Math.max(...panels.map(items => items.length)); part++) {
        const active = panels.map(items => items[part]).filter(Boolean);
        const above = Math.max(...active.map(item => item.above));
        const height = above + Math.max(...active.map(item => item.below));
        ensure(height);
        const top = y;
        const left = (PAGE.width - (width * active.length + gap * (active.length - 1))) / 2;
        active.forEach((panel, index) => {
          y = top;
          panel.draw(left + index * (width + gap), top + above);
        });
        y = top + height;
      }
    }
    return [...timed, ...other];
  }
  function drawChart(doc, geometry, left, originY, compact, { timing = false, showTime = true } = {}) {
    const { plot, points, invalidPoints, xTicks, connections, curves = [], extension, leading } = geometry;
    const unit = printableText(geometry.unit).replace(/^deg([CF])$/, "\u00b0$1");
    textStyle(doc, compact ? 7.5 : 8.5, true, COLOR.muted);
    const axisCenter = originY + plot.top + plot.height / 2;
    doc.text(unit, left + 8, axisCenter + doc.getTextWidth(unit) / 2, { angle: 90 });
    doc.setLineWidth(0.35);
    textStyle(doc, compact ? 7 : 7.5, false, COLOR.muted);
    for (const tick of electricalTicks(geometry)) {
      doc.setDrawColor(...COLOR.line);
      doc.line(left + plot.left, originY + tick.y, left + plot.left + plot.width, originY + tick.y);
      if (tick.label) doc.text(printableText(tick.label), left + plot.left - 7, originY + tick.y + 2.5, { align: "right" });
    }
    doc.setDrawColor(...COLOR.line);
    for (const tick of xTicks) {
      doc.line(left + tick.x, originY + plot.top, left + tick.x, originY + plot.top + plot.height);
      if (!showTime) continue;
      doc.text(tick.label, left + tick.x, originY + plot.top + plot.height + (compact ? 15 : 19), { align: "center" });
      if (tick.dateLabel) doc.text(tick.dateLabel, left + tick.x, originY + plot.top + plot.height + (compact ? 24 : 29), { align: "center" });
    }
    doc.setDrawColor(...COLOR.blue);
    doc.setLineWidth(1.1);
    doc.setLineDashPattern([], 0);
    for (const { from, to } of connections) {
      doc.line(left + from.x, originY + from.y, left + to.x, originY + to.y);
    }
    for (const { from, control1, control2, to } of curves) {
      doc.moveTo(left + from.x, originY + from.y);
      doc.curveTo(left + control1.x, originY + control1.y,
        left + control2.x, originY + control2.y, left + to.x, originY + to.y);
      doc.stroke();
    }
    doc.setLineDashPattern([4, 3], 0);
    for (const { from, to } of [leading, extension].filter(Boolean)) {
      doc.line(left + from.x, originY + from.y, left + to.x, originY + to.y);
    }
    doc.setLineDashPattern([], 0);
    doc.setFillColor(...COLOR.blue);
    points.forEach((point) => doc.circle(left + point.x, originY + point.y, compact ? 1.4 : 1.8, "F"));
    doc.setDrawColor(...COLOR.red);
    doc.setLineWidth(0.8);
    for (const point of invalidPoints.filter((item) => item.x !== null)) {
      const x = left + point.x;
      const markerY = originY + plot.top + plot.height + 6;
      doc.line(x - 1.8, markerY - 1.8, x + 1.8, markerY + 1.8);
      doc.line(x - 1.8, markerY + 1.8, x + 1.8, markerY - 1.8);
    }
    if (!timing) drawAnnotations(geometry, left, originY);
  }
  function drawAnnotations(geometry, left, originY, triggers) {
    const annotations = geometry.annotations || [];
    doc.setDrawColor(...COLOR.ink);
    doc.setLineWidth(0.65);
    const segment = ({ from, to }) => doc.line(left + from.x, originY + from.y, left + to.x, originY + to.y);
    for (const annotation of annotations) for (const guide of annotation.guides) {
      if (triggers?.has(guide.from.x)) continue;
      // Anchor every dash to chart coordinates. Coincident endpoints then
      // share the same gaps instead of overlapping into a solid guide.
      doc.setLineDashPattern([2, 2], guide.from.y % 4);
      segment(guide);
    }
    doc.setLineDashPattern([], 0);
    doc.setLineWidth(0.8);
    for (const annotation of annotations) {
      if (annotation.arrow) segment(annotation.arrow);
      annotation.arrowheads.forEach(segment);
      annotation.continuations.forEach(segment);
      if (annotation.marker) segment(annotation.marker);
    }
    if (annotations.length) {
      textStyle(doc, geometry.annotationLayout.fontSize, true);
      for (const { labelBox, labelLines } of annotations) {
        // PDF text changes the non-stroking color used by the next rectangle.
        // Restore white for every label, including labels after the first one.
        doc.setFillColor(255, 255, 255);
        doc.rect(left + labelBox.left, originY + labelBox.top, labelBox.width, labelBox.height, "F");
        for (const line of labelLines)
          doc.text(printableText(line.text), left + line.x, originY + line.y, { align: "center" });
      }
    }
  }
  function setupPhoto(run, photo, data, properties, index, total) {
    page(`${run.name || "Test run"} - Setup`);
    paragraph(`Photo ${index + 1} of ${total}`, { size: 9, color: COLOR.muted });
    const caption = photo.caption.trim();
    textStyle(doc, 9);
    const captionHeight = caption ? printableText(caption).split("\n")
      .flatMap((line) => doc.splitTextToSize(line || " ", WIDTH)).length * 13.05 + 7 : 0;
    const boxHeight = Math.min(360, PAGE.bottom - y - Math.min(captionHeight, 78) - 12);
    const fitted = fitImageInBox(properties.width, properties.height, WIDTH, boxHeight);
    doc.addImage(data, properties.fileType,
      PAGE.margin + (WIDTH - fitted.width) / 2, y + (boxHeight - fitted.height) / 2,
      fitted.width, fitted.height);
    y += boxHeight + 12;
    if (caption) paragraph(caption, { size: 9 });
  }
  return { page, paragraph, heading, table, chartGrid, setupPhoto, diagnostics, valveHeader };
}

async function runSetup(writer, doc, run, backend, onProgress) {
  const photos = run.setupPhotos || [];
  for (let index = 0; index < photos.length; index += 1) {
    const photo = photos[index];
    onProgress(`Adding setup photo ${index + 1} of ${photos.length} for ${run.name || "test run"}...`);
    const data = await setupImageData(photo, backend);
    let properties;
    try {
      properties = doc.getImageProperties(data);
      if (properties.width !== photo.width || properties.height !== photo.height)
        throw new Error("The image dimensions differ from the saved setup photo.");
    } catch (error) {
      throw new Error(`Setup photo "${printableText(photo.name)}" could not be decoded for the PDF: ${error.message || String(error)}`, { cause: error });
    }
    writer.setupPhoto(run, photo, data, properties, index, photos.length);
  }
}

function configuredSettings(writer, run, showRunName) {
  const { rows, differences, guide } = summarizeTestSettings(run);
  if (!rows.length) return;
  writer.page("Configured settings");
  if (showRunName) writer.paragraph(run.name || "Test run", { bold: true });
  writer.table([
    { label: "Function", width: 106 }, { label: "Location", width: 128 },
    { label: "Channels in use", width: 72, align: "center" }, { label: "Signal", width: 173 },
    { label: "Shared diagnostics", width: WIDTH - 479 },
  ], rows, { compact: guide.length > 0 });
  writer.table([
    { label: "Location", width: 254 }, { label: "Setting", width: 158 }, { label: "Selected value", width: WIDTH - 412 },
  ], differences, { caption: "Settings that differ", compact: guide.length > 0 });
  if (!guide.length) return;
  const twoColumns = guide.length > 4;
  const midpoint = twoColumns ? Math.ceil(guide.length / 2) : guide.length;
  const columns = [
    { label: "Diagnostic", width: 86 }, { label: "Purpose", width: WIDTH / (twoColumns ? 2 : 1) - 86 },
  ];
  const guideRows = twoColumns
    ? guide.slice(0, midpoint).map((entry, index) => [...entry, ...(guide[index + midpoint] || ["", ""])])
    : guide;
  writer.table(twoColumns ? [...columns, ...columns] : columns, guideRows, { caption: "What the diagnostics detect", compact: true });
}

function figureDescription(series, channel, deviceName) {
  const unit = String(series.unit ?? "").replace(/\s/g, "").toLowerCase();
  let measurement = "Recorded signal";
  if (series.kind === "digital") measurement = "Recorded state";
  else if (["a", "ma", "\u00b5a", "ua"].includes(unit)) measurement = "Measured current";
  else if (["v", "mv"].includes(unit)) measurement = "Measured voltage";
  else if (["\u00b0c", "\u00b0f", "degc", "degf", "k"].includes(unit)) measurement = "Measured temperature";
  if (/^V-\d/i.test(deviceName)) {
    const tag = String(series.name || channel.symbolicName || "").toUpperCase().replaceAll("_", "-");
    if (tag.endsWith("-POS") && measurement === "Measured current") return "Positioner current";
    if (tag.endsWith("-FB") && measurement === "Measured voltage") return "Feedback voltage";
    if (series.kind === "digital" && isDigitalOutputChannel(channel)) return "Valve command";
  }
  const instruments = { DP: "differential pressure transducer", PD: "pressure transducer", POS: "positioner" };
  for (const name of [channel.symbolicName, series.name, deviceName]) {
    const tag = String(name ?? "").trim().toUpperCase();
    const match = /^(DP|PD|TH|POS)(?:[-_]|$)|[-_](POS)(?:#\d+)?$/.exec(tag);
    if (!match) continue;
    const code = match[1] || match[2];
    if (code === "TH") return `${measurement} for thermocouple tag ${tag}`;
    return `${measurement} of ${instruments[code]}`;
  }
  return channel.role ? `${measurement} for the ${channel.role.toLowerCase()}` : measurement;
}

function channelChart(series, channel, run, deviceName, { deviceId, graphKey, name = series.name || "Recorded signal", style = "auto", measurements = [] } = {}) {
  return { series, name, style, measurements, deviceId, graphKey, deviceName, symbolicName: channel.symbolicName, description: figureDescription(series, channel, deviceName),
    location: `${stationName(run, channel.stationId)} | Slot ${channel.slot ?? "unspecified"} | ${channelLabel(channel)}`,
    showInitialState: isDigitalOutputChannel(channel) };
}

function channelDetails(writer, channel, run, { deferCharts = false, multiple = false, deviceName, manualAssessment = false } = {}) {
  const location = `${stationName(run, channel.stationId)} | Slot ${channel.slot ?? "unspecified"} | ${channelLabel(channel)}`;
  const details = channel.role ? `${location} | ${channel.role}` : location;
  const name = channel.symbolicName || channelLabel(channel);
  const result = resultLabel(channel.status);
  const { rawStatus } = channel;
  const source = rawStatus && !/^\s*ok\s*$/i.test(rawStatus) ? ` (source: ${rawStatus})` : "";
  // A manual assessment replaces the imported result. Keep a failed wiring
  // check visible even when the inspector has passed the device.
  const wiring = manualAssessment
    ? (result === "Failed" ? "Wiring check: Failed" : "")
    : `Test Result: ${result}${source}`;
  const color = wiring ? resultColor(result) : COLOR.ink;
  const populated = (channel.series || []).filter(series => series.points?.length);
  if (deferCharts) {
    // The graph titles identify the signals. Only call out a specific channel
    // here if it has a problem, a tester note, or no graph of its own.
    const exception = result === "Failed" || !populated.length;
    if (multiple && !exception && !channel.comment) return;
    const address = !populated.length ? details : multiple ? location : "";
    const detail = [address, !multiple || exception ? wiring : ""].filter(Boolean).join(" | ");
    if (detail) writer.paragraph(detail, { size: 8.5, gap: 4, lineHeight: 11, color });
  } else {
    writer.heading(name);
    if (!populated.length) writer.paragraph(details, { color: COLOR.muted });
    if (wiring) writer.paragraph(wiring, { bold: true, color });
  }
  if (channel.comment) writer.paragraph(`Tester comment: ${channel.comment}`);
  if (!deferCharts) for (const series of populated) {
    writer.chartGrid([channelChart(series, channel, run, deviceName)], run.clock);
    seriesAudit(writer, series);
  }
}

function seriesAudit(writer, series, name = series.name || "Recorded values") {
  const invalid = series.points.filter((point, index) => !isEventExcluded(series, index) && (point.valid === false || !Number.isFinite(point.value) || !Number.isFinite(point.timeMs)
    || (series.kind === "digital" && point.value !== 0 && point.value !== 1)
    || (point.previousRawValue !== undefined && point.previousRawValue !== "" && point.previousValue === null)));
  if (invalid.length) {
    writer.heading(`Invalid or unplottable values - ${name}`, 10);
    if (name !== (series.name || "Recorded values"))
      writer.paragraph(`Tag: ${series.name || "Recorded values"}`, { size: 8, color: COLOR.muted });
    writer.table([
      { label: "Recorded time", width: 200 },
      { label: "Previous reading", width: (WIDTH - 200) / 2 },
      { label: "New reading", width: (WIDTH - 200) / 2 },
    ], invalid.map(point => [
      point.time || (Number.isFinite(point.timeMs) ? formatSourceTime(point.timeMs, true) : "Not recorded"),
      point.previousRawValue ?? "Not recorded",
      point.rawValue ?? "Not recorded",
    ]), { compact: true });
  }
}

function graphMeasurements(writer, charts) {
  for (const { name, measurements } of charts) {
    if (!measurements.length) continue;
    writer.table([
      { label: "Name", width: WIDTH - 150 }, { label: "Result", width: 150 },
    ], measurements.map(({ measurement, result }) => [
      measurement.name, formatGraphMeasurementResult(result),
    ]), { caption: `Calculations - ${name}`, compact: true });
  }
}

function runSummary(writer, run) {
  writer.page(run.name || "Test run");
  reportComment(writer, "Overall test run comment", run.comment);
  const manualResults = run.devices.some(hasManualTestStatus);
  const columns = manualResults ? [
    { label: "Device name", width: WIDTH - 405 },
    { label: "Slot", width: 100 },
    { label: "Channels", width: 65 },
    { label: "Test Result", width: 95 },
    { label: "Result source", width: 145 },
  ] : [
    { label: "Device name", width: WIDTH - 378 },
    { label: "Slot", width: 118 },
    { label: "Channels", width: 80 },
    { label: "Test Result", width: 180 },
  ];
  writer.table(columns, run.devices.map((device) => [
    getDeviceDisplayName(device, run.graphTools) === device.name ? device.name
      : `${getDeviceDisplayName(device, run.graphTools)}\nSource device: ${device.name}`,
    [...new Set(device.channels.map((channel) => channel.slot).filter(Number.isInteger))]
      .sort((a, b) => a - b).join(", ") || "Unspecified",
    device.channels.length, resultLabel(getDeviceTestStatus(device)),
    ...(manualResults ? [hasManualTestStatus(device) ? "Manual assessment" : "Recorded"] : []),
  ]));
}

function valveSummary(writer, run, deviceGraphs) {
  const rows = valveRows(run.devices, deviceGraphs);
  if (!rows.length) return new Map();
  writer.page("Valve summary");
  writer.paragraph(run.name + "  |  " + rows.length + (rows.length === 1 ? " valve" : " valves") +
    "  |  NO = normally open. NC = normally closed." +
    (rows.some(row => row.manual) ? "  |  * Manual entry" : ""),
    { size: 8.5, gap: 4, color: COLOR.muted });
  writer.paragraph("Automatic currents use the minimum and maximum -POS readings. Review highlighted rows. " +
    "Current targets are 4 mA closed and 20 mA open (±" + CURRENT_BAND.toFixed(2) + " mA).",
    { size: 8.5, gap: 10, color: COLOR.muted });
  const centered = (label, width) => ({ label, width, align: "center" });
  writer.table([
    { label: "Valve", width: 58 }, { label: "Positioner", width: 78 }, { label: "Operation", width: 88 },
    centered("Closed · Min", 62), centered("Open · Max", 62), centered("Opening", 51),
    centered("Closing", 51), centered("Result", 56), { label: "Notes", width: WIDTH - 506 },
  ], rows.map(row => row.cells), {
    caption: "Positioner calibration and valve travel times",
    reviewRows: rows.map(row => row.review),
  });
  return new Map(rows.map(row => [row.device, row]));
}

function runAppendices(writer, run) {
  if (run.unassignedChannels?.length) {
    writer.page(`${run.name || "Test run"} - Unassigned channels`);
    writer.table([
      { label: "Station", width: 135 }, { label: "Slot / channel", width: 130 },
      { label: "Symbolic name", width: 180 }, { label: "Test Result", width: WIDTH - 445 },
    ], run.unassignedChannels.map((channel) => [stationName(run, channel.stationId),
      `${channel.slot ?? "?"} / ${channelLabel(channel)}`, channel.symbolicName || "Unassigned", resultLabel(channel.status)]));
    for (const channel of run.unassignedChannels) {
      if (channel.series?.some((series) => series.points?.length)) channelDetails(writer, channel, run);
      else if (channel.comment) {
        writer.heading(`${stationName(run, channel.stationId)} | Slot ${channel.slot ?? "?"} | ${channelLabel(channel)} | ${channel.symbolicName || "Unassigned"}`, 9);
        writer.paragraph(`Tester comment: ${channel.comment}`, { size: 8 });
      }
    }
  }
}

function drawFooters(doc, project, reportAt) {
  const count = doc.getNumberOfPages();
  drawReportFooter(doc, project, reportAt, 1, count);
  for (let page = 2; page <= count; page += 1) {
    doc.setPage(page);
    textStyle(doc, 7.5, false, COLOR.muted);
    const label = `Page ${page} of ${count}`;
    const lines = doc.splitTextToSize(printableText(`Revision ${project.revision} | Skid: ${project.skidName}`), WIDTH - doc.getTextWidth(label) - 20);
    if (lines.length > 2) throw new Error("Skid name is too long to fit in the report footer.");
    const prefix = project.status === "draft" ? "DRAFT - Pending approval | Preview" : "Approved";
    doc.text(`${prefix}: ${dateLabel(reportAt)}`, PAGE.margin, 589 - lines.length * 10);
    lines.forEach((line, index) => doc.text(line, PAGE.margin, 599 - (lines.length - index - 1) * 10));
    doc.text(label, PAGE.width - PAGE.margin, 599, { align: "right" });
  }
}

/** Render only the supplied snapshot. Never read newer live run data. */
export async function createTestReportPdf({ state, runId = null, backend, preview = false, timeRanges = {}, graphOrders = {}, onProgress = () => {} } = {}) {
  // Capture before the first await, so later UI edits cannot alter an in-flight export.
  const snapshot = structuredClone({ project: state?.project, testRuns: state?.testRuns, timeRanges, graphOrders });
  const reportAt = reportDate(snapshot, preview);
  const project = { ...snapshot.project, revision: revisionNumber(snapshot.project) };
  if (typeof project.skidName !== "string" || !project.skidName.trim())
    throw new Error("Name this skid before exporting its I/O test report.");
  if (!Array.isArray(snapshot.testRuns)) throw new Error("The closed revision's test runs are missing. Reload the revision before exporting.");
  const runs = runId === null ? snapshot.testRuns : snapshot.testRuns.filter((run) => run.id === runId);
  if (!runs.length) throw new Error("No saved test run was found in this closed revision.");
  if (runId !== null && runs.length !== 1) throw new Error("The closed revision contains duplicate test run identifiers.");
  if (!isRunDeviceMap(snapshot.timeRanges)) throw new Error("Manual graph time ranges must be grouped by test run and device.");
  if (!isRunDeviceMap(snapshot.graphOrders)) throw new Error("Graph orders must be grouped by test run and device.");
  const deviceRanges = new Map();
  const sourceDevices = new Map();
  const deviceGraphs = new Map();
  const preservedMeasurements = new Map();
  for (const run of runs) {
    if (run.walkdownId && run.walkdownId !== project.walkdownId)
      throw new Error("The test report contains data from another skid.");
    if (project.status === "draft") {
      run.name = run.name?.trim() || "Untitled test run";
      run.software = { name: run.software?.name?.trim() || "Pending", version: run.software?.version?.trim() || "Pending" };
    }
    if (typeof run.software?.name !== "string" || !run.software.name.trim()
      || typeof run.software?.version !== "string" || !run.software.version.trim())
      throw new Error("The saved test run is missing its software name or version.");
    // The preview and export share a private copy, including archived runs.
    run.software = { name: softwareLabel(run.software.name), version: importLabel(run.software.version) };
    if (!Array.isArray(run.devices) || run.devices.some((device) => !device.name || !Array.isArray(device.channels)))
      throw new Error("The saved test run has incomplete device data.");
    assertManualTestStatuses(run.devices);
    assertValveReports(run.devices);
    if (run.graphTools !== undefined) assertGraphTools(run.graphTools);
    // References and duration triggers use the complete approved run, regardless
    // of display filtering, graph order, drawing style, or the visible X range.
    const sourceRun = { ...run };
    const sourceEntries = runGraphEntries(sourceRun);
    const graphSettings = new Map();
    for (const entry of sourceEntries) {
      if (!graphSettings.has(entry.device)) graphSettings.set(entry.device, new Map());
      graphSettings.get(entry.device).set(entry.graphKey, entry);
    }
    const renderedGraphs = new Set();
    run.devices = run.devices.flatMap(device => {
      if (isNotApplicable(device.name) || isNotApplicable(device.status)) return [];
      const channels = device.channels.filter(applicableChannel);
      if (!channels.length && device.channels.length) return [];
      const filtered = { ...device, channels };
      sourceDevices.set(filtered, device);
      return [filtered];
    });
    run.unassignedChannels = (run.unassignedChannels || []).filter(applicableChannel);
    validateReportComment(run.comment, "overall test run comment");
    for (const device of run.devices) validateReportComment(device.comment, "device comment");
    validateSetupPhotos(run, project);
    const labels = pdfRunLabels(run, snapshot.testRuns.indexOf(run) + 1);
    run.name = labels.name;
    run.stations = (run.stations || []).map((station, index) => ({
      ...station, name: labels.station(station.name, index),
    }));
    run.comment = labels.text(run.comment);
    for (const device of run.devices) {
      device.comment = labels.text(device.comment);
      for (const channel of device.channels) channel.comment = labels.text(channel.comment);
      if (device.valveReport) for (const key of ["calibrationNote", "travelNote"])
        if (Object.hasOwn(device.valveReport, key)) device.valveReport[key] = labels.text(device.valveReport[key]);
    }
    for (const channel of run.unassignedChannels) channel.comment = labels.text(channel.comment);
    for (const photo of run.setupPhotos || []) photo.caption = labels.text(photo.caption);

    const ranges = Object.hasOwn(snapshot.timeRanges, run.id) ? snapshot.timeRanges[run.id] : {};
    if (!isRunDeviceMap(ranges)) throw new Error("Manual graph time ranges must be grouped by test run and device.");
    const orders = Object.hasOwn(snapshot.graphOrders, run.id) ? snapshot.graphOrders[run.id] : {};
    if (!isRunDeviceMap(orders)) throw new Error("Graph orders must be grouped by test run and device.");
    for (const device of run.devices) {
      const timeRange = Object.hasOwn(ranges, device.id) ? ranges[device.id] : undefined;
      if (Object.hasOwn(ranges, device.id) && !isTestTimeRange(timeRange, run.clock))
        throw new Error(`The manual graph time range for "${device.name}" is invalid. Select a start before the end within this test run.`);
      const graphOrder = Object.hasOwn(orders, device.id) ? orders[device.id] : undefined;
      if (Object.hasOwn(orders, device.id) && !isGraphOrder(graphOrder))
        throw new Error(`The graph order for "${device.name}" is invalid. Choose a list of graph identifiers.`);
      // Resolve keys against the original snapshot before removing N/A channels.
      // Filtering cannot shift legacy or repeated graph identities.
      const sourceDevice = sourceDevices.get(device);
      const charts = orderDeviceGraphs(sourceDevice, graphOrder)
        .filter(({ channel }) => applicableChannel(channel))
        .map(({ key, series, channel }) => {
          const entry = graphSettings.get(sourceDevice).get(key);
          renderedGraphs.add(JSON.stringify([entry.deviceId, entry.graphKey]));
          return channelChart(series, channel, run, sourceDevice.name, {
            deviceId: entry.deviceId, graphKey: key, name: entry.name, style: entry.settings.style || "auto",
            measurements: (entry.settings.measurements || []).map(measurement => ({
              measurement, result: resolveGraphMeasurement(sourceRun, measurement),
            })),
          });
        });
      deviceGraphs.set(device, charts);
      const deviceTimeRange = deviceCalculationTimeRange(device, sourceRun, charts.flatMap(chart => chart.measurements));
      deviceRanges.set(device, { timeRange, deviceTimeRange });
      for (const chart of charts) {
        // Use the same plotted observations as the PDF. Axis bounds, held
        // values and interpolated lines are not independent measurements.
        const plot = buildTestChart(chart.series, run.clock, { timeRange, deviceTimeRange });
        if (isValvePositioner(device, chart.series)) chart.observations = plot.points;
      }
    }
    for (const channel of run.unassignedChannels || [])
      for (const series of channel.series || [])
        if (series.points?.length) buildTestChart(series, run.clock);
    // Authored calculations survive applicability filtering and later source
    // replacement even when their owning graph no longer has a chart page.
    preservedMeasurements.set(run, (run.graphTools?.graphs || [])
      .filter(settings => settings.measurements?.length && !renderedGraphs.has(JSON.stringify([settings.deviceId, settings.graphKey])))
      .map(settings => {
        const matches = sourceEntries.filter(entry => entry.deviceId === settings.deviceId && entry.graphKey === settings.graphKey);
        const entry = matches.length === 1 ? matches[0] : null;
        const sourceDevice = sourceRun.devices.find(device => device.id === settings.deviceId);
        const deviceName = getDeviceDisplayName(sourceDevice || { id: settings.deviceId, name: "Unavailable device" }, run.graphTools);
        const name = settings.name || entry?.name || "Unavailable graph";
        return {
          name: `${deviceName} / ${name}`,
          measurements: settings.measurements.map(measurement => {
            const result = resolveGraphMeasurement(sourceRun, measurement);
            return { measurement, result: entry ? result : { ...result, status: "unresolved", unavailable: true,
              durationMs: null, value: null, reason: "The graph this calculation belongs to is no longer available in this test run." } };
          }),
        };
      }));
  }
  if (runs.some((run) => run.setupPhotos?.length)) {
    if (typeof backend?.getPhotoUrl !== "function")
      throw new Error("Connect to the private photo storage before exporting test setup photos.");
    if (backend.walkdownId && backend.walkdownId !== project.walkdownId)
      throw new Error("The photo connection belongs to another skid.");
  }
  onProgress("Loading test report assets...");
  const [regular, bold, logo] = await Promise.all([
    reportFont("NotoSans-Regular.ttf"), reportFont("NotoSans-Bold.ttf"), loadReportLogo(),
  ]);
  const doc = new jsPDF({ orientation: "landscape", unit: "pt", format: "letter", compress: true });
  doc.addFileToVFS("NotoSans-Regular.ttf", regular);
  doc.addFont("NotoSans-Regular.ttf", "NotoSans", "normal");
  doc.addFileToVFS("NotoSans-Bold.ttf", bold);
  doc.addFont("NotoSans-Bold.ttf", "NotoSans", "bold");
  doc._reportBoldFont = true;
  doc.setCreationDate(`D:${reportAt.toISOString().replace(/[-:T]/g, "").slice(0, 14)}+00'00'`);
  doc.setProperties({
    title: `${project.status === "draft" ? "DRAFT - " : ""}I/O test report - ${printableText(project.skidName)} - Revision ${project.revision}`,
    subject: `${project.status === "draft" ? "Draft" : "Approved"} QC revision ${project.revision}; ${runs.some(run => run.devices.some(hasManualTestStatus)) ? "manual device assessments, " : ""}recorded I/O wiring results and logged observations`,
    author: "Jeevy Fabrication", creator: "Jeevy DCS QC Report",
  });
  const cover = { ...project, skidName: project.skidName.trim().replace(/\s+/g, " ") };
  const coverStyle = { size: 10, lineHeight: 14, gap: 3 };
  const coverDetails = [];
  if (runs.length === 1) {
    const [run] = runs;
    coverDetails.push(
      { text: `Software: ${run.software.name} | Version: ${run.software.version}`, bold: true },
      { text: `Run time span: ${rangeLabel(run.clock)}` },
      { text: `Clock: ${clockLabel(run.clock)}` },
    );
  }
  coverDetails.push(...reportSignatories(project).map((text) => ({ text })));
  const detailsHeight = coverDetails.reduce((height, { text, bold }) => {
    textStyle(doc, coverStyle.size, bold);
    return height + paragraphLines(doc, text).length * coverStyle.lineHeight + coverStyle.gap;
  }, 0);
  const revisionBottom = 425;
  const detailGap = 20;
  const titleOffset = Math.max(-100, Math.min(0, PAGE.bottom - revisionBottom - detailGap - detailsHeight));
  const revisionY = drawCover(doc, cover, reportAt, logo, "Test Result",
    { revisionBottom: revisionBottom + titleOffset, titleOffset });
  const writer = reportWriter(doc, revisionY + detailGap);
  for (const { text, bold } of coverDetails) writer.paragraph(text, { ...coverStyle, bold });
  if (runs.length > 1) {
    writer.table([
      { label: "Test run", width: 167 }, { label: "Software / version", width: 156 },
      { label: "Run time span", width: 180 }, { label: "Clock", width: WIDTH - 565 },
      { label: "Named devices", width: 62 },
    ], runs.map((run) => [
      run.name || "Test run", `${run.software.name}\n${run.software.version}`,
      rangeLabel(run.clock), clockLabel(run.clock), run.devices.length,
    ]), { compact: true });
  }
  for (const run of runs) {
    onProgress(`Building ${run.name || "test run"}...`);
    configuredSettings(writer, run, runs.length > 1);
    runSummary(writer, run);
    const valves = valveSummary(writer, run, deviceGraphs);
    await runSetup(writer, doc, run, backend, onProgress);
    for (const device of run.devices) {
      const deviceName = getDeviceDisplayName(device, run.graphTools);
      writer.page(deviceName);
      const charts = deviceGraphs.get(device);
      const valve = valves.get(device);
      const manualAssessment = hasManualTestStatus(device);
      const result = resultLabel(getDeviceTestStatus(device));
      const resultText = `Device Test Result: ${result}${manualAssessment ? " (manual assessment)" : ""}`;
      const compactTimes = valve && valve.opening !== "-" && valve.closing !== "-"
        && charts.flatMap(chart => chart.measurements).length === 2
        && writer.valveHeader(deviceName, resultText, resultColor(result), valve);
      if (deviceName !== device.name)
        writer.paragraph(`Source device: ${device.name}`, { size: 9, color: COLOR.muted });
      if (!compactTimes && (device.channels.length > 1 || manualAssessment))
        writer.paragraph(resultText, { bold: true, color: resultColor(result) });
      for (const channel of device.channels) channelDetails(writer, channel, run, {
        multiple: device.channels.length > 1,
        deferCharts: true, deviceName: device.name, manualAssessment,
      });
      const { timeRange, deviceTimeRange } = deviceRanges.get(device);
      const displayed = writer.chartGrid(charts, run.clock, timeRange, deviceTimeRange);
      if (!compactTimes) graphMeasurements(writer, displayed);
      reportComment(writer, "Device comment", device.comment);
      for (const { series, name } of displayed) seriesAudit(writer, series, name);
    }
    if (preservedMeasurements.get(run).length) {
      writer.page(`${run.name || "Test run"} - Preserved duration calculations`);
      graphMeasurements(writer, preservedMeasurements.get(run));
    }
    runAppendices(writer, run);
  }
  drawFooters(doc, project, reportAt);
  onProgress("Test report ready");
  return doc.output("blob");
}
