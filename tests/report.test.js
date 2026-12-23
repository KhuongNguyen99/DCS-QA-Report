import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import {
  createInspectionPdf,
  approvedReportDate,
  fitImageInBox,
  printableText,
  qualityFor,
} from "../src/report.js";

const schedule = JSON.parse(
  await readFile(new URL("../src/data/schedule.json", import.meta.url), "utf8"),
);
const layout = await readFile(
  new URL("../public/assets/conduit-layout.png", import.meta.url),
);
const logo = await readFile(
  new URL("../public/assets/jeevy-logo-black.png", import.meta.url),
);
const regularFont = await readFile(
  new URL("../public/assets/NotoSans-Regular.ttf", import.meta.url),
);
const boldFont = await readFile(
  new URL("../public/assets/NotoSans-Bold.ttf", import.meta.url),
);
const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP88OMPAwMDEwMYAAAizgLoOA4+wgAAAABJRU5ErkJggg==",
  "base64",
);
const CLOSED_AT = new Date("2026-11-16T16:00:00Z");
function closedProject(overrides = {}) {
  return { ...schedule.project, status: "closed", closedAt: CLOSED_AT.toISOString(),
    closedBy: "inspector-1", closedByName: "QC Inspector", ...overrides };
}

async function pdfContent(blob) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const raw = bytes.toString("latin1");
  const objects = new Map(
    [...raw.matchAll(/(?:^|\n)(\d+) 0 obj\r?\n([\s\S]*?)\r?\nendobj/g)].map(
      ([, id, body]) => [id, body],
    ),
  );
  const streamFor = (body) => {
    const marker = body?.match(/stream\r?\n/);
    const length = Number(body?.match(/\/Length\s+(\d+)/)?.[1]);
    if (!marker || !Number.isSafeInteger(length)) return "";
    // Compressed bytes can end with CR; use /Length instead of consuming it as a line ending.
    const start = marker.index + marker[0].length;
    const stream = body.slice(start, start + length);
    try {
      return inflateSync(Buffer.from(stream, "latin1")).toString("latin1");
    } catch {
      return stream;
    }
  };
  // Decode jsPDF's embedded Noto subset to verify the actual page text.
  const fonts = new Map();
  const resources = [...objects.values()].find((body) => /\/Font\s*<</.test(body));
  for (const [, font, id] of resources.matchAll(/\/F(\d+)\s+(\d+) 0 R/g)) {
    const unicodeId = objects.get(id)?.match(/\/ToUnicode\s+(\d+) 0 R/)?.[1];
    if (!unicodeId) continue;
    const glyphs = new Map(
      [...streamFor(objects.get(unicodeId)).matchAll(/<([0-9a-fA-F]{4})><([0-9a-fA-F]{4})>/g)].map(
        ([, glyph, code]) => [glyph.toUpperCase(), String.fromCharCode(parseInt(code, 16))],
      ),
    );
    fonts.set(font, glyphs);
  }
  const streams = [...objects.values()]
    .filter((body) => /\/Type\s*\/Page\b/.test(body))
    .map((body) => {
      const contentId = body.match(/\/Contents\s+(\d+) 0 R/)?.[1];
      return streamFor(objects.get(contentId));
    });
  const blocks = streams.map((stream) => [...stream.matchAll(/BT\r?\n([\s\S]*?)\r?\nET/g)].map(([, block]) => {
    const hex = block.match(/<([0-9a-fA-F]+)>\s*Tj/)?.[1];
    const font = block.match(/\/F(\d+)\s+[\d.]+\s+Tf/)?.[1];
    const text = hex ? [...hex.matchAll(/.{4}/g)].map(([glyph]) => fonts.get(font)?.get(glyph.toUpperCase()) || "").join("")
      : block.match(/\((.*?)\)\s*Tj/)?.[1] || "";
    const xy = block.match(/([\d.+-]+) ([\d.+-]+) Td/);
    return { text, x: xy ? Number(xy[1]) : null, y: xy ? 612 - Number(xy[2]) : null };
  }));
  const pages = blocks.map((page) => page.map((block) => block.text).join("\n"));
  return { raw, text: pages.join("\n"), pages, streams, blocks };
}

async function compactReport(state, reportSchedule = schedule) {
  const originalFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => {
    const path = String(url);
    fetched.push(path);
    const payload = path.includes("conduit-layout") ? layout
      : path.includes("jeevy-logo-black") ? logo
        : path.includes("NotoSans-Regular") ? regularFont
          : path.includes("NotoSans-Bold") ? boldFont : tinyPng;
    return new Response(new Blob([payload], {
      type: path.includes(".ttf") ? "font/ttf" : "image/png",
    }));
  };
  try {
    const blob = await createInspectionPdf({
      schedule: reportSchedule,
      state: { project: { ...closedProject(), skidName: "Skid 01" },
        records: [], photos: [], comments: [], ...state },
      backend: { getPhotoUrl: async (photo) => `/private/${photo.id}` },
    });
    return { ...await pdfContent(blob), fetched };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function evidencePhotos(key, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${key}-${index + 1}`, recordKey: key,
    name: `evidence-${key.split(":")[1]}-${index + 1}.png`,
    createdAt: "2026-11-15T14:00:00Z", createdBy: "Inspector A",
  }));
}

test('inspection PDF preserves the saved photo order for each target', async () => {
  const key = `device:${schedule.devices[0].id}`;
  const photos = evidencePhotos(key, 3).reverse();
  const { fetched } = await compactReport({ photos });
  assert.deepEqual(fetched.filter(path => path.startsWith('/private/')), photos.map(photo => `/private/${photo.id}`));
});

test("QC cover distinguishes the saved manual checker from the revision signatory", async () => {
  const state = { project: closedProject({
    skidName: "Skid Names", checkedByName: "  Nguyễn Văn An  ",
    closedByName: "Jane Reviewer", closedByTitle: "Project Manager",
  }), inspector: { name: "Current exporter" } };
  const saved = structuredClone(state);
  const { pages, text } = await compactReport(state);
  assert.match(pages[0], /Checked by: Nguyễn Văn An\nSigned off by: Jane Reviewer, Project Manager/);
  assert.equal(text.match(/Checked by:/g)?.length, 1);
  assert.equal(text.match(/Signed off by:/g)?.length, 1);
  assert.doesNotMatch(text, /Approved by:|Current exporter/);
  assert.deepEqual(state, saved);
});

test("archived QC covers report missing signatories without borrowing the exporter identity", async () => {
  const state = { project: closedProject({ skidName: "Archived Skid" }),
    inspector: { name: "Current exporter" } };
  const { pages } = await compactReport(state);
  assert.match(pages[0], /Checked by: Not recorded\nSigned off by: QC Inspector/);
  assert.equal(Object.hasOwn(state.project, "checkedByName"), false);
  state.project.checkedByName = "  ";
  state.project.closedByName = "";
  state.project.closedByTitle = "Current role without a saved name";
  const missing = await compactReport(state);
  assert.match(missing.pages[0], /Checked by: Not recorded\nSigned off by: Not recorded/);
  assert.doesNotMatch(missing.text, /Current exporter|Current role/);
});

test("QC export snapshots signatories and nested evidence before asynchronous asset loading", async () => {
  const originalFetch = globalThis.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const requestedPhotos = [];
  globalThis.fetch = async (url) => {
    await gate;
    const path = String(url);
    const payload = path.includes("conduit-layout") ? layout
      : path.includes("jeevy-logo-black") ? logo
        : path.includes("NotoSans-Regular") ? regularFont
          : path.includes("NotoSans-Bold") ? boldFont : tinyPng;
    return new Response(new Blob([payload], { type: path.includes(".ttf") ? "font/ttf" : "image/png" }));
  };
  try {
    const key = "device:saved";
    const state = {
      project: closedProject({ skidName: "Saved Skid", checkedByName: "Saved Checker",
        closedByName: "Saved Signatory", closedByTitle: "Saved Title" }),
      catalog: [{ key, label: "Saved Device" }],
      records: [{ key, quality: "good" }],
      photos: evidencePhotos(key, 1),
      comments: [{ recordKey: key, text: "Saved inspection evidence" }],
    };
    const pending = createInspectionPdf({ state, backend: { getPhotoUrl: async (photo) => {
      requestedPhotos.push(photo.id);
      return `/private/${photo.id}`;
    } } });
    Object.assign(state.project, { revision: 99, skidName: "Mutated Skid", checkedByName: "Mutated Checker",
      closedByName: "Mutated Signatory", closedByTitle: "Mutated Title" });
    state.catalog[0].label = "Mutated Device";
    state.records[0].quality = "bad";
    state.photos[0].id = "mutated-photo";
    state.comments[0].text = "Mutated evidence";
    release();
    const { pages, text } = await pdfContent(await pending);
    assert.match(pages[0], /Checked by: Saved Checker\nSigned off by: Saved Signatory, Saved Title/);
    assert.match(text, /Saved Device\nPassed/);
    assert.match(text, /Saved inspection evidence/);
    assert.doesNotMatch(text, /Mutated|Revision 99/);
    assert.deepEqual(requestedPhotos, ["device:saved-1"]);
  } finally { globalThis.fetch = originalFetch; }
});

function photoPlacements(stream) {
  return [...stream.matchAll(/([\d.]+) 0 0 ([\d.]+) ([\d.]+) ([\d.]+) cm\s*\/I\d+ Do/g)]
    .map(([, width, height, x, y]) => ({ width: +width, height: +height, x: +x, y: +y }));
}

function detailPagesFor(pages, streams, name) {
  return pages.map((text, index) => ({ text, stream: streams[index] }))
    .filter(({ text }) => text.split("\n")[2] === name);
}

function assertPlainDetail(text, name, quality) {
  assert.equal(text.split("\n")[2], name);
  if (quality) assert.ok(text.split("\n").includes(quality), text);
  else assert.doesNotMatch(text, /\b(?:Passed|Failed|Unrated)\b/);
  assert.doesNotMatch(text, /\b(?:Complete|Completed|In progress|Not started|Unrated)\b/);
  assert.doesNotMatch(text, /Quality:|Cable pairs:|Evidence photos|Captured |\(continued\)|\(cont\.\)/);
  assert.doesNotMatch(text, /Inspector A|evidence-[^\s]+\.png|Nov 15, 2026|photo\s*\|\s*\d+ comment/i);
}

for (const count of [1, 2, 3, 4, 6]) {
  test(`${count} photos and comments fit on one plain page per device and terminal`, async () => {
    const keys = ["terminal:A", `device:${schedule.devices[0].id}`];
    const photos = keys.flatMap((key) => evidencePhotos(key, count));
    const { pages, streams, fetched } = await compactReport({
      photos,
      records: keys.map((key) => ({ key, complete: true, quality: "good",
        completedAt: "2026-11-16T15:00:00Z", completedBy: "Inspector A" })),
      comments: keys.map((recordKey) => ({ recordKey, authorName: "Inspector A",
        createdAt: "2026-11-16T15:00:00Z",
        text: `Verified ${recordKey}: cable labels and wiring are correct.` })),
    });
    const names = ["Terminal A", schedule.devices[0].name];
    assert.equal(fetched.filter((path) => path.startsWith("/private/")).length, photos.length);
    for (let index = 0; index < names.length; index += 1) {
      const details = detailPagesFor(pages, streams, names[index]);
      assert.equal(details.length, 1, pages.join("\n---\n"));
      const { text, stream } = details[0];
      assert.ok(text.includes(`Verified ${keys[index]}`));
      assertPlainDetail(text, names[index], "Passed");
      assert.match(text, /Comments/);
      for (const photo of photos.filter((photo) => photo.recordKey === keys[index]))
        assert.ok(!text.includes(photo.name), photo.name);
      const placements = photoPlacements(stream);
      assert.equal(placements.length, count);
      placements.forEach(({ x, y, width, height }) => {
        assert.ok(x >= 43.1 && x + width <= 748.9);
        assert.ok(y >= 53.9 && y + height <= 568.9);
        assert.ok(height >= 109.9, `Photo height ${height} should remain readable`);
        assert.ok(Math.abs(width - height) < 0.01); // Square fixture keeps its aspect ratio.
      });
    }
  });
}

test("equipment photos and comments fit on one plain page for each scheduled item", async () => {
  const equipment = schedule.equipment;
  const counts = [1, 4, 6];
  const keys = equipment.map((item) => `equipment:${item.id}`);
  const photos = keys.flatMap((key, index) => evidencePhotos(key, counts[index]));
  const { pages, streams, fetched } = await compactReport({
    photos,
    records: keys.map((key, index) => ({
      key, complete: true, quality: index === 1 ? "bad" : "good",
      completedAt: "2026-11-16T15:00:00Z", completedBy: "Inspector A",
    })),
    comments: keys.map((recordKey) => ({
      recordKey, authorName: "Inspector A", createdAt: "2026-11-16T15:00:00Z",
      text: `Verified ${recordKey}: enclosure, wiring, and labeling are correct.`,
    })),
  });
  assert.equal(fetched.filter((path) => path.startsWith("/private/")).length, photos.length);
  for (let index = 0; index < equipment.length; index += 1) {
    const detailPages = detailPagesFor(pages, streams, equipment[index].name);
    assert.equal(detailPages.length, 1, equipment[index].name);
    const { text, stream } = detailPages[0];
    assert.match(text, new RegExp(`Verified ${keys[index]}`));
    assertPlainDetail(text, equipment[index].name, index === 1 ? "Failed" : "Passed");
    assert.match(text, /Comments/);
    for (const photo of photos.filter((item) => item.recordKey === keys[index]))
      assert.ok(!text.includes(photo.name), photo.name);
    assert.equal(photoPlacements(stream).length, counts[index]);
  }
});

test("a target with evidence and no quality has no rating on its detail page", async () => {
  const key = "terminal:B";
  const { pages, streams } = await compactReport({
    photos: evidencePhotos(key, 1),
    comments: [{ recordKey: key, text: "Connector inspected." }],
  });
  const details = detailPagesFor(pages, streams, "Terminal B");
  assert.equal(details.length, 1);
  assertPlainDetail(details[0].text, "Terminal B");
  assert.match(details[0].text, /Connector inspected\./);
  assert.equal(photoPlacements(details[0].stream).length, 1);
});

test("inspection overview lists all 47 targets with only names and rated quality", async () => {
  const completeKey = "equipment:control-box";
  const startedKey = "equipment:solenoid-box";
  const { pages, streams } = await compactReport({
    photos: evidencePhotos(completeKey, 1).concat(evidencePhotos(startedKey, 1)),
    records: [
      { key: completeKey, complete: true, quality: "good" },
      { key: startedKey, complete: false, quality: "bad" },
    ],
  });
  assert.equal(photoPlacements(streams[1]).length, 1); // Conduit layout only.
  assert.doesNotMatch(pages[1], /complete|progress|evidence|photo|Generated|Inspector|Quality:/i);
  const summary = pages.filter((page) => page.includes("Inspection overview")).join("\n");
  assert.ok(summary);
  assert.equal(pages.filter(page => page.includes("Inspection overview")).length, 1);
  for (const plate of schedule.accessPlates) assert.ok(summary.includes(`Access plate ${plate.id}`));
  assert.match(summary, /Control Box\nPassed/);
  assert.match(summary, /Solenoid Box\nFailed/);
  assert.ok(summary.split("\n").includes("Transducer Panel"));
  assert.doesNotMatch(summary, /\b(?:Complete|In progress|Not started|Unrated)\b|Quality:|Cable pairs|photo|comment|coverage/i);
  for (const group of schedule.groups) assert.ok(summary.includes(`Terminal ${group.id}`), group.id);
  for (const device of schedule.devices) assert.ok(summary.includes(device.name), device.name);
  assert.equal(schedule.groups.length + schedule.devices.length, 36);
  assert.equal(schedule.groups.length + schedule.devices.length + schedule.equipment.length + schedule.accessPlates.length, 47);
});

test("equipment overflow repeats its heading and retains every photo and comment", async () => {
  const key = "equipment:control-box";
  const photos = evidencePhotos(key, 8);
  const note = Array.from({ length: 80 }, (_, index) =>
    `Equipment check ${index + 1}: enclosure seals and terminal wiring verified.`).join("\n");
  const { pages, text, streams } = await compactReport({
    photos,
    records: [{ key, complete: true, quality: "good" }],
    comments: [{ recordKey: key, authorName: "Inspector A",
      createdAt: "2026-11-16T15:00:00Z", text: note }],
  });
  const details = detailPagesFor(pages, streams, "Control Box");
  assert.ok(details.length >= 2);
  details.forEach(({ text: pageText }) => assertPlainDetail(pageText, "Control Box", "Passed"));
  for (const photo of photos) assert.ok(!text.includes(photo.name), photo.name);
  const normalized = details.map(({ text: pageText }) => pageText).join("\n").replace(/\s+/g, "");
  for (const line of note.split("\n"))
    assert.ok(normalized.includes(line.replace(/\s+/g, "")), line);
  assert.equal(details.reduce((sum, { stream }) => sum + photoPlacements(stream).length, 0), 8);
  assert.equal(streams.reduce((sum, stream) => sum + photoPlacements(stream).length, 0), 10); // Cover, layout, 8 photos.
});

test("many photos and long notes continue with their target name and lose no evidence", async () => {
  const key = `device:${schedule.devices[0].id}`;
  const photos = evidencePhotos(key, 13);
  const note = Array.from({ length: 100 }, (_, index) =>
    `Check ${index + 1}: verified cable routing, labels, and terminal connections.`).join("\n");
  const { pages, text, streams, fetched } = await compactReport({ photos,
    records: [{ key, complete: false, quality: "bad" }],
    comments: [{ recordKey: key, authorName: "Inspector A",
      createdAt: "2026-11-16T15:00:00Z", text: note }],
  });
  assert.equal(new Set(fetched.filter((path) => path.startsWith("/private/"))).size, 13);
  assert.equal(fetched.filter((path) => path.startsWith("/private/")).length, 13);
  const details = detailPagesFor(pages, streams, schedule.devices[0].name);
  assert.ok(details.length >= 2);
  details.forEach(({ text: pageText }) => assertPlainDetail(pageText, schedule.devices[0].name, "Failed"));
  for (const photo of photos) assert.ok(!text.includes(photo.name), photo.name);
  const normalized = details.map(({ text: pageText }) => pageText).join("\n").replace(/\s+/g, "");
  for (const line of note.split("\n")) assert.ok(normalized.includes(line.replace(/\s+/g, "")), line);
  assert.equal(details.reduce((sum, { stream }) => sum + photoPlacements(stream).length, 0), 13);
  assert.equal(streams.reduce((sum, stream) => sum + photoPlacements(stream).length, 0), 15); // Cover, layout, 13 evidence images.
});

test("image placement preserves aspect ratio without cropping", () => {
  assert.deepEqual(fitImageInBox(4000, 2000, 500, 400), {
    width: 500,
    height: 250,
  });
  assert.deepEqual(fitImageInBox(1000, 4000, 500, 400), {
    width: 100,
    height: 400,
  });
  assert.throws(() => fitImageInBox(0, 100, 500, 400), /positive/);
});

test("Vietnamese and Latin text remain intact; unsupported characters remain visible", () => {
  assert.equal(printableText("“Valve” → café"), '"Valve" -> café');
  assert.equal(printableText("Kiểm tra đầu cáp"), "Kiểm tra đầu cáp");
  assert.equal(printableText("Проверка кабеля"), "Проверка кабеля");
  assert.equal(printableText("检查"), "[U+68C0][U+67E5]");
});

test("quality labels are independent of completion and explicit when unrated", () => {
  const state = {
    records: [
      { key: "terminal:A", complete: false, quality: "bad" },
      { key: "device:V-3571#1", complete: true, quality: "good" },
    ],
  };
  assert.equal(qualityFor("terminal:A", state), "Failed");
  assert.equal(qualityFor("device:V-3571#1", state), "Passed");
  assert.equal(qualityFor("terminal:B", state), "Unrated");
});

test("full report paginates plain comments, includes private photos, and dates every page", async () => {
  const originalFetch = globalThis.fetch;
  const fetched = [];
  const progress = [];
  const photos = [1, 2, 3].map((number) => ({
    id: `photo-${number}`,
    recordKey: `device:${schedule.devices[0].id}`,
    path: `private/${number}`,
    name: `evidence-${number}.png`,
    width: 1,
    height: 1,
    createdAt: "2026-11-15T14:00:00Z",
    createdBy: "inspector-1",
  }));
  const state = {
    project: { ...closedProject(), revision: 17, skidName: "Pump House A" },
    inspector: {
      id: "inspector-1",
      name: "QC Inspector",
      email: "qa@example.com",
    },
    records: [
      {
        key: `device:${schedule.devices[0].id}`,
        complete: true,
        quality: "good",
        completedAt: "2026-11-15T15:00:00Z",
        completedBy: "inspector-1",
      },
      {
        key: `terminal:${schedule.groups[0].id}`,
        complete: false,
        quality: "bad",
      },
    ],
    photos,
    comments: [
      {
        id: "long",
        recordKey: `device:${schedule.devices[0].id}`,
        text: "Observed cable routing and terminal labeling. ".repeat(90),
        createdAt: "2026-11-15T14:30:00Z",
        authorName: "QC Inspector",
      },
      {
        id: "long-2",
        recordKey: `device:${schedule.devices[0].id}`,
        text: "Second inspection note with the complete cable route. ".repeat(
          75,
        ),
        createdAt: "2026-11-15T14:45:00Z",
        authorName: "QC Inspector",
      },
      {
        id: "terminal",
        recordKey: `terminal:${schedule.groups[0].id}`,
        text: "Terminal inspected; photograph pending.",
        createdAt: "2026-11-15T14:30:00Z",
        authorName: "QC Inspector",
      },
    ],
  };
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    const payload = String(url).includes("conduit-layout")
      ? layout
      : String(url).includes("jeevy-logo-black")
        ? logo
        : String(url).includes("NotoSans-Regular")
          ? regularFont
          : String(url).includes("NotoSans-Bold")
            ? boldFont
            : tinyPng;
    return new Response(
      new Blob([payload], {
        type: String(url).includes(".ttf") ? "font/ttf" : "image/png",
      }),
    );
  };
  try {
    const blob = await createInspectionPdf({
      schedule,
      state,
      backend: { getPhotoUrl: async (photo) => `/private/${photo.id}` },
      onProgress: (update) => progress.push(update),
    });
    const { raw, text, pages: pageTexts, streams } = await pdfContent(blob);
    assert.ok(raw.startsWith("%PDF-"));
    const pages = (raw.match(/\/Type\s*\/Page\b/g) || []).length;
    assert.ok(pages >= 6);
    assert.equal(
      (
        raw.match(
          /\/MediaBox\s*\[\s*0\s+0\s+792(?:\.0*)?\s+612(?:\.0*)?\s*\]/g,
        ) || []
      ).length,
      pages,
    );
    assert.equal((text.match(/Jeevy Fabrication/g) || []).length, pages);
    assert.match(text, /450k Skid x7 - DCS/); // Page header.
    assert.match(text, /450k skid x7 - DCS/); // Cover title.
    assert.match(raw, /450k skid x7 - DCS - QC Report - Pump House A/); // Full subtitle in PDF metadata.
    assert.match(raw, /\/CreationDate\s*\(D:20261116/);
    assert.doesNotMatch(raw, /\/Author\s*\((?:QC Inspector|qa@example\.com|inspector-1)\)/);
    assert.equal((text.match(/Revision 17/g) || []).length, pages + 1);
    assert.match(pageTexts[0], /QC Report - Pump House A/);
    assert.match(pageTexts[0], /November 16, 2026/);
    assert.equal(pageTexts.length, pages);
    pageTexts.forEach((pageText, index) => {
      assert.match(pageText, /Revision 17 \| Skid: Pump House A/);
      assert.match(pageText, /Approved date: Nov 16, 2026/);
      assert.match(pageText, new RegExp(`Page ${index + 1} of ${pages}`));
    });
    assert.match(pageTexts[0], /Checked by: Not recorded\nSigned off by: QC Inspector/);
    assert.doesNotMatch(pageTexts.slice(1).join("\n"), /QC Inspector/);
    assert.doesNotMatch(text, /qa@example\.com|inspector-1|evidence-[123]\.png|Captured |Nov 15, 2026/);
    assert.equal(streams.reduce((sum, stream) => sum + photoPlacements(stream).length, 0), 5);
    for (let page = 1; page <= pages; page += 1) {
      assert.match(text, new RegExp(`Page ${page} of ${pages}`));
    }
    assert.equal(
      fetched.filter((url) => url.startsWith("/private/")).length,
      3,
    );
    assert.equal(progress.at(-1), "Report ready");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("general walkdown notes retain non-Latin text and paginate without changing target coverage", async () => {
  const originalFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    const payload = String(url).includes("conduit-layout")
      ? layout
      : String(url).includes("jeevy-logo-black")
        ? logo
        : String(url).includes("NotoSans-Regular")
          ? regularFont
          : boldFont;
    return new Response(
      new Blob([payload], {
        type: String(url).includes(".ttf") ? "font/ttf" : "image/png",
      }),
    );
  };
  try {
    const blob = await createInspectionPdf({
      schedule,
      state: {
        project: { ...closedProject(), skidName: "Проверка A" },
        inspector: { id: "inspector-1", name: "QC Inspector" },
        records: [],
        photos: [],
        comments: [
          {
            id: "general-1",
            recordKey: "walkdown:general",
            authorName: "Инспектор",
            createdAt: "2026-11-16T14:00:00Z",
            text: "Проверка кабеля и общей компоновки. ".repeat(110),
          },
          {
            id: "general-2",
            recordKey: "walkdown:general",
            authorName: "Nguyễn Văn An",
            createdAt: "2026-11-16T14:20:00Z",
            text: "Ghi chú kiểm tra tổng thể cho toàn bộ skid. ".repeat(95),
          },
        ],
      },
      backend: null,
    });
    const { raw, pages } = await pdfContent(blob);
    assert.ok((raw.match(/\/Type\s*\/Page\b/g) || []).length >= 5);
    pages.forEach((pageText) =>
      assert.match(pageText, /Revision 3 \| Skid: Проверка A/),
    );
    const notes = pages.filter((pageText) => pageText.includes("Walkdown comments")).join("\n");
    assert.ok(notes);
    assert.doesNotMatch(notes, /Инспектор|Nguyễn Văn An|notes across|Captured |Nov 16, 2026,/);
    const normalized = notes.replace(/\s+/g, "");
    assert.ok(normalized.includes("Проверкакабеляиобщейкомпоновки."));
    assert.ok(normalized.includes("Ghichúkiểmtratổngthểchotoànbộskid."));
    assert.equal(fetched.length, 4); // Layout, logo, and two fonts; no private images.
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("report refuses to omit evidence assigned outside the schedule", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Blob([layout], { type: "image/png" }));
  try {
    await assert.rejects(
      () =>
        createInspectionPdf({
          schedule,
          state: {
            project: closedProject({ skidName: "Pump House A" }),
            records: [],
            comments: [],
            photos: [{ id: "orphan", recordKey: "device:UNKNOWN" }],
          },
          backend: { getPhotoUrl: async () => "/photo" },
        }),
      /not assigned to a scheduled target/,
    );
    await assert.rejects(
      () =>
        createInspectionPdf({
          schedule,
          state: {
            project: closedProject({ skidName: "Pump House A" }),
            records: [],
            comments: [],
            photos: [{ id: "orphan-equipment", recordKey: "equipment:UNKNOWN" }],
          },
          backend: { getPhotoUrl: async () => "/photo" },
        }),
      /not assigned to a scheduled target/,
    );
    await assert.rejects(
      () =>
        createInspectionPdf({
          schedule,
          state: {
            project: closedProject({ skidName: "Pump House A" }),
            records: [],
            photos: [],
            comments: [
              {
                id: "orphan",
                recordKey: "device:UNKNOWN",
                text: "Unassigned note",
              },
            ],
          },
        }),
      /not assigned to a scheduled target/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("report requires a named skid before loading assets", async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("Assets should not be fetched");
  };
  try {
    for (const skidName of [undefined, "  "]) {
      await assert.rejects(
        () =>
          createInspectionPdf({
            schedule,
            state: {
              project: { ...closedProject(), skidName },
              records: [],
              photos: [],
              comments: [],
            },
          }),
        /Name this skid/,
      );
    }
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("report rejects evidence or backend data from another skid before loading assets", async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("Assets should not be fetched");
  };
  const state = {
    project: { ...closedProject(), skidName: "Pump House A", walkdownId: "skid-a" },
    records: [],
    photos: [],
    comments: [],
  };
  try {
    await assert.rejects(
      () => createInspectionPdf({ schedule, state, backend: { walkdownId: "skid-b" } }),
      /selected skid does not match/,
    );
    await assert.rejects(
      () =>
        createInspectionPdf({
          schedule,
          state: {
            ...state,
            photos: [{ recordKey: `device:${schedule.devices[0].id}`, walkdownId: "skid-b" }],
          },
          backend: { walkdownId: "skid-a", getPhotoUrl: async () => "/photo" },
        }),
      /evidence from another skid/,
    );
    await assert.rejects(
      () =>
        createInspectionPdf({
          schedule,
          state: {
            ...state,
            photos: [{ recordKey: "equipment:control-box", walkdownId: "skid-b" }],
          },
          backend: { walkdownId: "skid-a", getPhotoUrl: async () => "/photo" },
        }),
      /evidence from another skid/,
    );
    await assert.rejects(
      () =>
        createInspectionPdf({
          schedule,
          state: {
            ...state,
            comments: [{ recordKey: "walkdown:general", walkdownId: "skid-b" }],
          },
          backend: { walkdownId: "skid-a" },
        }),
      /evidence from another skid/,
    );
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("draft or invalid approval metadata prevents export before fetching report assets", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; throw new Error("Unexpected fetch"); };
  try {
    for (const closedAt of [null, "2026-11-17", new Date("invalid"), "invalid", "2026-13-30T00:00:00Z"]) {
      await assert.rejects(() => createInspectionPdf({
        schedule,
        state: { project: closedProject({ skidName: "Skid A", closedAt }), records: [], photos: [], comments: [] },
      }), /approval date is invalid/);
    }
    for (const overrides of [
      { status: "draft" }, { status: undefined }, { revision: undefined },
      { revision: null }, { revision: 0 }, { revision: 1.5 }, { revision: "3" },
    ]) {
      await assert.rejects(() => createInspectionPdf({
        schedule,
        state: { project: closedProject({ skidName: "Skid A", ...overrides }), records: [], photos: [], comments: [] },
      }), /Approve and close this revision/);
    }
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("closed revision exports retain their UTC approval date and revision across time zones", async () => {
  const project = closedProject({
    skidName: "Skid Date Test", revision: 1, closedAt: "2026-11-17T00:30:00+05:30",
  });
  assert.equal(approvedReportDate({ project }).toISOString(), "2026-11-16T19:00:00.000Z");
  const previousZone = process.env.TZ;
  try {
    process.env.TZ = "Pacific/Kiritimati";
    const { raw, pages } = await compactReport({ project });
    assert.match(raw, /\/CreationDate\s*\(D:20261116190000\+00'00'\)/);
    assert.match(pages[0], /November 16, 2026/);
    assert.match(pages[0], /QC Report - Skid Date Test/);
    pages.forEach((page) => {
      assert.match(page, /Revision 1 \| Skid: Skid Date Test/);
      assert.match(page, /Approved date: Nov 16, 2026/);
      assert.doesNotMatch(page, /\bQA\b|Good\/Bad/);
    });
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test("closed revision PDF names and coverage come from its frozen catalog", async () => {
  const catalog = [
    { key: "equipment:control-box", kind: "equipment", terminal: null, label: "Original control cabinet" },
    { key: "terminal:A", kind: "terminal", terminal: "A", label: "Original terminal A" },
    { key: "device:LEGACY-9", kind: "device", terminal: "A", label: "Original valve 9" },
  ];
  const state = {
    catalog,
    photos: evidencePhotos("device:LEGACY-9", 1),
    records: [{ key: "device:LEGACY-9", quality: "bad" }],
    comments: [{ recordKey: "device:LEGACY-9", text: "Closed revision's original evidence." }],
  };
  const changedSchedule = structuredClone(schedule);
  changedSchedule.equipment[0].name = "Renamed control cabinet";
  changedSchedule.devices = [];
  for (const currentSchedule of [changedSchedule, null]) {
    const { pages, text } = await compactReport(state, currentSchedule);
    const overview = pages.filter((page) => page.includes("Inspection overview")).join("\n");
    assert.match(overview, /Original control cabinet[\s\S]*Original terminal A[\s\S]*Original valve 9/);
    assert.match(overview, /Original valve 9\nFailed/);
    assert.match(text, /Closed revision's original evidence\./);
    assert.doesNotMatch(text, /Renamed control cabinet|Solenoid Box|Transducer Panel|Access plate AP/);
  }
});

test("invalid frozen catalogs and evidence outside the closed catalog fail before asset loading", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; throw new Error("Unexpected fetch"); };
  const target = { key: "terminal:A", kind: "terminal", terminal: "A", label: "Terminal A" };
  const state = { project: closedProject({ skidName: "Skid A" }), records: [], photos: [], comments: [] };
  try {
    for (const catalog of [null, [], {}, [null], [{ ...target, key: " " }],
      [{ ...target, label: " " }], [target, { ...target, label: "Second label" }],
      [target, { ...target, key: "terminal:B" }]]) {
      await assert.rejects(() => createInspectionPdf({ schedule, state: { ...state, catalog } }), /catalog/);
    }
    for (const extra of [
      { photos: [{ recordKey: "terminal:B" }] },
      { comments: [{ recordKey: "terminal:B", text: "Other target" }] },
      { records: [{ key: "terminal:B", quality: "bad" }] },
    ]) {
      await assert.rejects(() => createInspectionPdf({ schedule,
        state: { ...state, catalog: [target], ...extra },
        backend: { getPhotoUrl: async () => "/photo" },
      }), /not assigned to a scheduled target/);
    }
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("120-character skid and signatory names fit the QC cover and preserve the wrapped footer", async () => {
  const originalFetch = globalThis.fetch;
  const skidName = "W".repeat(120);
  globalThis.fetch = async (url) => {
    const value = String(url);
    const payload = value.includes("conduit-layout")
      ? layout
      : value.includes("jeevy-logo-black")
        ? logo
        : value.includes("NotoSans-Regular")
          ? regularFont
          : boldFont;
    return new Response(
      new Blob([payload], {
        type: value.includes(".ttf") ? "font/ttf" : "image/png",
      }),
    );
  };
  try {
    const blob = await createInspectionPdf({
      schedule,
      state: {
        project: { ...closedProject(), skidName, checkedByName: "W".repeat(120),
          closedByName: "W".repeat(120), closedByTitle: "W".repeat(120) },
        records: [],
        photos: [],
        comments: [],
      },
    });
    const { pages, blocks } = await pdfContent(blob);
    assert.ok(pages.length > 1);
    assert.match(pages[0].replace(/\n/g, ""), new RegExp(`QC Report - ${skidName}`));
    const cover = pages[0].replace(/\s+/g, "");
    assert.ok(cover.includes(`Checkedby:${"W".repeat(120)}`));
    assert.ok(cover.includes(`Signedoffby:${"W".repeat(120)},${"W".repeat(120)}`));
    assert.doesNotMatch(pages.slice(1).join("\n"), /Checked by:|Signed off by:/);
    const coverBody = blocks[0].filter(({ text }) => !/^(?:Approved date:|Revision 3 \| Skid:|Page )/.test(text));
    // The last wrapped footer line may contain only the remaining skid name.
    const footerStart = blocks[0].findIndex(({ text }) => text.startsWith("Approved date:"));
    assert.ok(blocks[0].slice(0, footerStart).every(({ y }) => y < 558));
    assert.ok(coverBody.some(({ text }) => text.startsWith("Signed off by:")));
    pages.forEach((pageText, index) => {
      const footer = pageText
        .split("Revision 3 | Skid: ")[1]
        .split(`Page ${index + 1} of ${pages.length}`)[0]
        .replace(/Approved date: [^\n]+/g, "")
        .replace(/\n/g, "");
      assert.equal(footer, skidName);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the QC PDF keeps AP1 evidence and status separate from AP2 and terminal A", async () => {
  const key = "access-plate:AP1";
  const { pages, streams } = await compactReport({
    photos: evidencePhotos(key, 1),
    records: [{ key, complete: true, quality: "good" }],
    comments: [{ recordKey: key, text: "Plate installed." }],
  });
  const details = detailPagesFor(pages, streams, "Access plate AP1");
  assert.equal(details.length, 1);
  assertPlainDetail(details[0].text, "Access plate AP1", "Passed");
  assert.match(details[0].text, /Plate installed/);
  assert.equal(photoPlacements(details[0].stream).length, 1);
  assert.equal(detailPagesFor(pages, streams, "Access plate AP2").length, 0);
  assert.equal(detailPagesFor(pages, streams, "Terminal A").length, 0);
});
