export const DEFAULT_TEST_SOFTWARE = "I/O test software";

// Older runs can contain the product name in generated titles, source labels
// and import notes. Only format the display text. Source matching, draft merges
// and the approval snapshot must continue to use the original values.
const legacyProduct = /(?:Siemens\s+)?PRONETA(?:\s+(?:Basic|Professional))?/gi;

export function importLabel(value) {
  if (typeof value !== "string") return value;
  return value.replace(/The PRONETA export row order/gi, "The export row order")
    .replace(legacyProduct, "IO");
}

export function runLabel(value) {
  return value?.replace(legacyProduct, "I/O test")
    .replace(/^I\/O test\s+I\/O test\b/i, "I/O test");
}

export function softwareLabel(value) {
  return value?.replace(legacyProduct, DEFAULT_TEST_SOFTWARE);
}

// An event-only import can use the log's basename as its station name. Keep
// a recognizable hardware address, never the export or continuation suffix.
// These labels belong to the PDF copy only. Never change source IDs or tags.
export function pdfRunLabels(run, number) {
  const filenames = new Map();
  const stems = new Set();
  const add = (value, label) => {
    if (typeof value !== "string") return;
    const name = value.split(/[\\/]/).pop().trim();
    if (!name) return;
    filenames.set(name.toLowerCase(), label);
    const stem = name.replace(/\.[^.]+$/, "");
    stems.add(stem.toLowerCase());
    if (/[-_ ](?:log|parameters?|results?)(?:[-_ ]|$)/i.test(stem)) filenames.set(stem.toLowerCase(), label);
  };
  for (const source of run.sources || []) add(source.name, source.kind === "log" ? "test log" : "test data");
  for (const entry of run.deviceReplacements || []) add(entry.source, "test log");
  for (const [index, photo] of (run.setupPhotos || []).entries()) add(photo.name, "setup photo " + (index + 1));

  const names = [...filenames.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^$()|[\]\\]/g, "\\$&"));
  const references = names.length ? new RegExp("(?<![\\w-])(?:" + names.join("|") + ")(?![\\w-])", "gi") : null;
  const text = value => references && typeof value === "string"
    ? value.replace(references, match => filenames.get(match.toLowerCase())) : value;
  const fileLabel = value => stems.has(value.toLowerCase()) || filenames.has(value.toLowerCase())
    || /\.(csv|mpr|xml|jpe?g|png|webp|heic|heif)$/i.test(value)
    || /[-_](?:log|parameters?|results?)(?:[-_]|$)/i.test(value);
  function station(value, index) {
    const name = (value || "").trim().split(/[\\/]/).pop();
    const address = /^(RIO[-_ ][a-z0-9]+)(?=[-_. ])/i.exec(name);
    if (address) return address[1].toUpperCase().replace(/[_ ]/, "-");
    if (/^RIO-[a-z0-9]+$/i.test(name)) return name;
    return name && !fileLabel(name) ? importLabel(name) : "Station " + (index + 1);
  }
  const name = run.name && fileLabel(run.name.trim()) ? "I/O test " + number : runLabel(text(run.name));
  return { name, station, text };
}
