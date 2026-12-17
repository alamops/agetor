import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiTransitError } from "@/lib/net-retry";
import type { PluginOption } from "../../../shared/claude-ext.ts";
import { PluginOptionsBody, optionChanges, type OptionsDraft, type PluginOptionsFormProps } from "./PluginOptionsForm.tsx";

const option = (over: Partial<PluginOption> = {}): PluginOption => ({ key: "team", label: "Team", type: "string", required: false, sensitive: false, configured: false, ...over });
const SECRET = option({ key: "apiToken", label: "API token", sensitive: true, required: true });
const noop = () => {};
const form = (options: PluginOption[], over: Partial<PluginOptionsFormProps> & { initialDraft?: OptionsDraft } = {}): string =>
  renderToStaticMarkup(<PluginOptionsBody titleId="t" id="notes@acme" options={{ state: "ready", options }} saving={false} error={null} onSave={noop} onReadAgain={noop} onClose={noop} {...over} />);
const control = (html: string, key: string): string => new RegExp(`<(?:input|button)[^>]*data-testid="claude-ext-plugins-option-${key}(?:-trigger)?"[^>]*>`).exec(html)![0];
const changes = (options: PluginOption[], draft: OptionsDraft) => {
  const { values, errors } = optionChanges(options, draft);
  return { values: { ...values }, errors: { ...errors } };
};

describe("what is sent", () => {
  test("only what changed, in the option's own type", () => {
    const options = [option({ configured: true, value: "red" }), option({ key: "max", type: "number", configured: true, value: 3 }), option({ key: "on", type: "boolean", configured: true, value: true }), option({ key: "other" })];
    expect(changes(options, {})).toEqual({ values: {}, errors: {} });
    expect(changes(options, { team: "red", max: "3", on: true })).toEqual({ values: {}, errors: {} });
    expect(changes(options, { team: "blue", max: " 4 ", on: false })).toEqual({ values: { team: "blue", max: 4, on: false }, errors: {} });
  });

  test("an empty secret is not sent, so the saved one stays; a missing required one is an error", () => {
    expect(changes([{ ...SECRET, configured: true }], { apiToken: "" })).toEqual({ values: {}, errors: {} });
    expect(changes([SECRET], { apiToken: "" }).errors).toEqual({ apiToken: "This needs a value." });
    expect(changes([SECRET], {}).errors).toEqual({ apiToken: "This needs a value." });
    expect(changes([{ ...SECRET, configured: true }], { apiToken: "x" }).values).toEqual({ apiToken: "x" });
  });

  test("an optional value can be cleared, a required one only when it has a default", () => {
    const stored = { configured: true, value: "red" };
    expect(changes([option(stored)], { team: "" }).values).toEqual({ team: "" });
    expect(changes([option({ ...stored, required: true })], { team: " " })).toEqual({ values: {}, errors: { team: "This needs a value." } });
    expect(changes([option({ ...stored, required: true, default: "blue" })], { team: "" })).toEqual({ values: { team: "" }, errors: {} });
    expect(changes([option({ required: true, default: "blue" })], {}).errors).toEqual({});
    expect(changes([option()], { team: "" }).values).toEqual({});
  });

  test("a number that is none is an error, never dropped", () => {
    expect(changes([option({ key: "max", type: "number" })], { max: "12e" })).toEqual({ values: {}, errors: { max: "This has to be a number." } });
  });

  test("Off can be saved for a switch that had no value", () => {
    expect(changes([option({ key: "on", type: "boolean", required: true })], { on: false })).toEqual({ values: { on: false }, errors: {} });
  });

  test("a key that is a name every object has is only an option", () => {
    const { values, errors } = optionChanges([option({ key: "constructor", required: true }), option({ key: "__proto__" })], Object.fromEntries([["__proto__", "x"]]));
    expect(Object.keys(errors)).toEqual(["constructor"]);
    expect(JSON.stringify(values)).toBe('{"__proto__":"x"}');
  });
});

describe("the form", () => {
  test("a secret is a password field that starts empty, saved or not, whatever the core sent", () => {
    const html = form([{ ...SECRET, configured: true, value: "leaked", default: "also-leaked" }]);
    expect(control(html, "apiToken")).toContain('type="password"');
    expect(control(html, "apiToken")).toContain('value=""');
    expect(control(html, "apiToken")).toContain("Leave empty to keep it");
    expect(html).not.toContain("leaked");
    expect(control(form([SECRET]), "apiToken")).not.toContain("Leave empty");
  });

  test("other values are filled in; choices are a picker; a switch without a value is neither On nor Off", () => {
    const html = form([option({ configured: true, value: "red" }), option({ key: "size", label: "Size", choices: ["S", "L"], configured: true, value: "L" }), option({ key: "on", label: "Alerts", type: "boolean", default: true })]);
    expect(control(html, "team")).toContain('value="red"');
    expect(control(html, "size")).toContain('aria-haspopup="listbox"');
    expect(html).toMatch(/claude-ext-plugins-option-size-trigger[\s\S]*?>L</);
    expect(html.match(/aria-checked="false"/g)).toHaveLength(2);
    expect(html).not.toContain('aria-checked="true"');
    expect(html).toContain("Without a value: On.");
  });

  test("every option has a label, its help, and the text of the plugin cannot hide anything", () => {
    const html = form([option({ label: "Te\u202eam", description: "Which\u200b team", type: "directory" })]);
    expect(html).toContain("Te\\u202eam</label>");
    expect(html).toContain("Which\\u200b team The full path of a folder.");
  });

  test("nothing to save says so; an option nobody touched is not called wrong yet, a touched one is", () => {
    const save = (html: string) => /<button[^>]*data-testid="claude-ext-plugins-options-save"[^>]*>/.exec(html)![0];
    expect(save(form([option()]))).toContain('aria-disabled="true"');
    expect(form([option()])).toContain("Nothing was changed yet.");
    expect(form([SECRET])).not.toContain("This needs a value.");
    expect(save(form([SECRET]))).not.toContain('disabled="');
    expect(form([option({ key: "max", type: "number" })], { initialDraft: { max: "x" } })).toContain("This has to be a number.");
    expect(save(form([option()], { initialDraft: { team: "x" }, saving: true }))).toContain('aria-disabled="true"');
  });

  test("loading, a failed read with a way to try again, no options, and a failed save", () => {
    expect(form([], { options: { state: "loading" } })).toContain("Reading the options…");
    const failed = form([], { options: { state: "failed", error: "Claude Code did not answer." } });
    expect(failed).toMatch(/The options could not be read<.*Claude Code did not answer\./);
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("claude-ext-plugins-options-save");
    expect(form([])).toContain("This plugin has no options.");
    expect(form([option()], { error: new Error("It was refused.") })).toMatch(/role="alert"[\s\S]*>The options were not saved<[\s\S]*It was refused\./);
    const lost = form([option()], { error: new ApiTransitError("failed in transit") });
    expect(lost).toContain("does not know whether this was done");
    expect(lost).not.toContain("The options were not saved");
  });
});
