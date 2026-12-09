import assert from "node:assert/strict";
import test from "node:test";
import {
  createInspectionDefaults,
  inspectionModelDefaults,
  matchesHeader,
  normalizeHeaderRule,
  normalizePromptRule,
  promptAvailable,
} from "../src/inspection.ts";

test("custom signatures use complete bytes and honor their offset", () => {
  const { headerRules } = createInspectionDefaults();
  const draft = {
    ...headerRules[0],
    id: "custom",
    name: " Custom ",
    mime: " Image/TIFF ",
    offset: 2,
    signature: "4949 2a00",
  };
  const custom = normalizeHeaderRule(draft, headerRules);
  assert.deepEqual(
    [custom.preset, custom.mime, custom.signature],
    [false, "image/tiff", "49 49 2A 00"],
  );
  const sample = Uint8Array.of(0, 0, 0x49, 0x49, 0x2a, 0);
  assert.ok(matchesHeader(custom, sample));
  assert.ok(!matchesHeader(custom, sample.subarray(0, 5)));
  assert.ok(!matchesHeader({ ...custom, offset: 0 }, sample));
  assert.ok(!matchesHeader({ ...custom, enabled: false }, sample));
  for (const fields of [
    { signature: "" },
    { signature: "1 2" },
    { signature: "GG" },
    { offset: -1 },
    { offset: 1.5 },
    { mime: "png" },
  ]) {
    assert.throws(() =>
      normalizeHeaderRule({ ...draft, ...fields }, headerRules),
    );
  }
  assert.throws(() =>
    normalizeHeaderRule({ ...draft, name: headerRules[0].name }, headerRules),
  );
});

test("available prompt policies require a compatible enabled model and usable keywords", () => {
  const { promptRules } = createInspectionDefaults();
  assert.deepEqual(
    promptRules.map((rule) => promptAvailable(rule, inspectionModelDefaults)),
    [true, true, true],
  );
  const draft = {
    ...promptRules[0],
    name: " 复核 ",
    keywords: [" 提及 ", "提及", "引用"],
  };
  const rule = normalizePromptRule(draft, promptRules, inspectionModelDefaults);
  assert.deepEqual(rule.keywords, ["提及", "引用"]);
  assert.equal(rule.name, "复核");
  for (const models of [
    [],
    inspectionModelDefaults.map((m) => ({ ...m, enabled: false })),
    inspectionModelDefaults.map((m) => ({ ...m, kind: "moderation" as const })),
  ]) {
    assert.equal(promptAvailable(rule, models), false);
    assert.throws(() => normalizePromptRule(rule, promptRules, models));
    assert.doesNotThrow(() =>
      normalizePromptRule({ ...rule, enabled: false }, promptRules, models),
    );
  }
  assert.throws(() =>
    normalizePromptRule(
      { ...rule, keywords: [" "] },
      promptRules,
      inspectionModelDefaults,
    ),
  );
  assert.throws(() =>
    normalizePromptRule(
      { ...rule, prompt: " " },
      promptRules,
      inspectionModelDefaults,
    ),
  );
});
