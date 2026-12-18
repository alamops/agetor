import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiTransitError } from "@/lib/net-retry";
import { MarketplacesSection, type MarketplacesSectionProps } from "./MarketplacesSection.tsx";

const noop = () => {};
const section = (over: Partial<MarketplacesSectionProps> = {}): string =>
  renderToStaticMarkup(
    <MarketplacesSection
      marketplaces={[{ name: "acme", source: "https://git.example/acme.git", updatedAt: Date.UTC(2026, 5, 15, 12), actions: ["update", "remove"] }]}
      allowed={["user", "project"]} readOnly={false} busyOf={() => null} source="" onSourceChange={noop} adding={false} addError={null}
      onAdd={noop} onUpdate={noop} onRemove={noop} {...over}
    />,
  );
const tag = (html: string, testId: string): string | undefined => new RegExp(`<(?:button|input)[^>]*data-testid="${testId}"[^>]*>[^<]*`).exec(html)?.[0];

describe("marketplaces", () => {
  test("a row has its address, its date and its named actions", () => {
    const html = section();
    expect(html).toContain("https://git.example/acme.git");
    expect(html).toMatch(/Updated [^<]*2026/);
    expect(tag(html, "claude-ext-plugins-marketplace-update-acme")).toContain('aria-label="Update the marketplace acme"');
    expect(tag(html, "claude-ext-plugins-marketplace-remove-acme")).toContain('aria-label="Remove the marketplace acme"');
  });

  test("while one of them runs, both wait and it says which", () => {
    const html = section({ busyOf: () => "remove" });
    expect(tag(html, "claude-ext-plugins-marketplace-remove-acme")).toContain("Removing…");
    expect(tag(html, "claude-ext-plugins-marketplace-update-acme")).toContain('aria-disabled="true"');
  });

  test("adding needs an address and says so; only the allowed places are offered", () => {
    const empty = section();
    expect(tag(empty, "claude-ext-plugins-marketplace-add")).toContain('aria-disabled="true"');
    expect(empty).toContain("Type its address first.");
    expect(empty).toContain("claude-ext-plugins-marketplace-scope-project");
    expect(empty).not.toContain("claude-ext-plugins-marketplace-scope-local");
    expect(tag(section({ source: "  " }), "claude-ext-plugins-marketplace-add")).toContain('aria-disabled="true"');
    expect(tag(section({ source: "acme/plugins" }), "claude-ext-plugins-marketplace-add")).not.toContain('disabled="');
  });

  test("while one is added the form waits; why it was not added is beside the field", () => {
    const adding = section({ source: "acme/plugins", adding: true });
    expect(adding).toContain("Adding…");
    expect(tag(adding, "claude-ext-plugins-marketplace-add")).toContain('aria-disabled="true"');
    const failed = section({ source: "x", addError: new Error("could not reach x") });
    expect(failed).toMatch(/role="alert"[^>]*>It was not added\. could not reach x</);
    expect(tag(failed, "claude-ext-plugins-marketplace-source")).toContain('aria-invalid="true"');
    // An answer that was lost names the marketplace, in one sentence with one full stop.
    const lost = section({ source: " acme/plugins ", addError: new ApiTransitError("failed in transit") });
    expect(lost).toMatch(/role="alert"[^>]*>The marketplace “acme\/plugins” may or may not have been added\. The connection was lost/);
    expect(lost).not.toContain("It was not added");
  });

  test("none yet, and a list that can only be read", () => {
    expect(section({ marketplaces: [] })).toContain("No marketplace was added yet.");
    const html = section({ readOnly: true });
    expect(html).toContain("acme");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
  });

  test("a long name or address is cut on screen and whole in the tooltip; hidden characters are written out", () => {
    const name = "m".repeat(200);
    const html = section({ marketplaces: [{ name, source: `\u202e${"s".repeat(200)}`, actions: [] }] });
    expect(html).toMatch(new RegExp(`class="[^"]*truncate[^"]*" title="${name}"`));
    expect(html).toContain(`title="\\u202e${"s".repeat(200)}"`);
    expect(html).not.toContain("\u202e");
  });
});
