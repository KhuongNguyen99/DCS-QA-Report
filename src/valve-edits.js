// A missing field follows the chart. A blank note intentionally suppresses its
// generated text. Saved overrides belong to the device in this run only.
const OPERATIONS = ["Opens on FB rise", "Normally closed", "Normally open", "Dual solenoid"];
export const VALVE_FIELDS = {
  positioner: { label: "Positioner", limit: 80 },
  operation: { label: "Operation", choices: OPERATIONS },
  closedMa: { label: "Closed (mA)", current: true, limit: 16 },
  openMa: { label: "Open (mA)", current: true, limit: 16 },
  calibrationNote: { label: "Calibration note", note: true, limit: 500 },
  travelNote: { label: "Travel time note", note: true, limit: 500 },
};

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validText = (value, limit) => typeof value === "string" && value.length <= limit && !value.includes("\0");
export function valveFieldError(key, value) {
  if (!Object.hasOwn(VALVE_FIELDS, key)) return "Unknown valve field.";
  const field = VALVE_FIELDS[key];
  if (field.choices) return field.choices.includes(value) ? "" : "Choose a valve operation.";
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
        (VALVE_FIELDS[key].choices?.includes(value) ?? validText(value, VALVE_FIELDS[key].limit))));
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
