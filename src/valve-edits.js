// Dual solenoids have separate opening and closing feedback, with no NO/NC designation.
const NC = { label: "NC - Spring load", normallyOpen: false, legacy: ["Normally closed", "Opens on FB rise"] };
const NO = { label: "NO - Spring load", normallyOpen: true, legacy: ["Normally open"] };
const DUAL = { label: "dual solenoids", dual: true, legacy: ["Dual solenoid"] };
const OPERATIONS = [NC, NO, DUAL];

export function defaultValveOperation(tag) {
  if (tag === "V-3511" || tag === "V-3541") return DUAL;
  return tag === "V-3501-Y" ? NO : NC;
}

// Read old operations without changing stored reports or recovered drafts.
export function valveOperation(value) {
  return OPERATIONS.find(option => option.label === value || option.legacy.includes(value));
}

const currentField = heading => ({ heading, label: heading + " (mA)", current: true, limit: 16 });

// A missing field follows the chart. A blank note suppresses its generated text.
export const VALVE_FIELDS = {
  positioner: { label: "Positioner", limit: 80 },
  operation: { label: "Operation", choices: OPERATIONS.map(option => option.label) },
  closedMa: currentField("Closed Current"),
  openMa: currentField("Open Current"),
  calibrationNote: { label: "Calibration note", note: true, limit: 500 },
  travelNote: { label: "Travel time note", note: true, limit: 500 },
};

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validText = (value, limit) => typeof value === "string" && value.length <= limit && !value.includes("\0");
export function valveFieldError(key, value) {
  if (!Object.hasOwn(VALVE_FIELDS, key)) return "Unknown valve field.";
  const field = VALVE_FIELDS[key];
  if (key === "operation") return valveOperation(value) ? "" : "Choose a valve operation.";
  if (!validText(value, field.limit)) return "Invalid text or length.";
  if (field.current && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return "Enter a number in mA or restore Auto.";
  if (key === "positioner" && !value.trim()) return "Enter a positioner tag or restore Auto.";
  return "";
}

// Include partial numbers while typing so local recovery never loses a draft.
export function validValveDraft(reports) {
  return object(reports) && Object.keys(reports).length <= 250 &&
    Object.entries(reports).every(([id, report]) => id && validText(id, 160) && object(report) &&
      Object.entries(report).every(([key, value]) => Object.hasOwn(VALVE_FIELDS, key) &&
        (key === "operation" ? Boolean(valveOperation(value)) : validText(value, VALVE_FIELDS[key].limit))));
}

export function assertValveReports(devices) {
  for (const device of devices) {
    if (!Object.hasOwn(device, "valveReport")) continue;
    if (!object(device.valveReport)) throw new Error("Invalid valve calibration and notes for " + device.name);
    for (const [key, value] of Object.entries(device.valveReport)) {
      const issue = valveFieldError(key, value);
      if (issue) throw new Error(device.name + " · " + (VALVE_FIELDS[key]?.label || "Valve report") + " — " + issue);
    }
  }
}
