// Static contract of ExtensionPicker's two variants: the launch surfaces get a
// full-width trigger with no Agents group; RunPanel's toolbar keeps the compact one.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ExtensionPicker, ExtensionPickerEmpty } from "./ExtensionPicker.tsx";

const base = { extensions: [], value: "", onChange: () => {}, textareaRef: { current: null } };

describe("ExtensionPicker variants", () => {
  test("launch: full-width trigger, no Agents in its label", () => {
    const html = renderToStaticMarkup(<ExtensionPicker {...base} variant="launch" />);
    expect(html).toContain("MCP · Skills · Plugins · Prompts");
    expect(html).not.toContain("Agents");
    expect(html).toMatch(/data-testid="extension-picker-trigger"[^>]*class="(?:[^"]*\s)?w-full[\s"]/);
  });
  test("toolbar (default): the compact trigger keeps Agents", () => {
    const html = renderToStaticMarkup(<ExtensionPicker {...base} />);
    expect(html).toContain("MCP · Skills · Plugins · Agents · Prompts");
    expect(html).not.toMatch(/data-testid="extension-picker-trigger"[^>]*class="(?:[^"]*\s)?w-full[\s"]/);
  });
});

// The footer, the closing of the popover and the focus need a browser: e2e/run-panel-header.spec.ts.
describe("the empty list", () => {
  const empty = (nothingFound: boolean, onManage?: () => void) => renderToStaticMarkup(<ExtensionPickerEmpty nothingFound={nothingFound} launch={false} onManage={onManage} />);

  test("with nothing installed it offers the manager, where something can be added", () => {
    const html = empty(true, () => {});
    expect(html).toContain("No MCP servers, skills, plugins, or agents found for this project, and no saved prompts.");
    expect(html).toContain('data-testid="extension-picker-manage"');
  });
  test("with no match, or with no manager for this surface, it offers nothing", () => {
    expect(empty(false, () => {})).toContain("No matches.");
    expect(empty(false, () => {})).not.toContain("extension-picker-manage");
    expect(empty(true)).not.toContain("extension-picker-manage");
  });
});
