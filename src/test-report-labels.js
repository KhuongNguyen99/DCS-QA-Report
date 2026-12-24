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
