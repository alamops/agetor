// The manager's field wrappers. That they are the manager's only text fields, and that none takes dictation, is checked on
// the sources by `src/mainview/dictation-fields.test.ts`.
import { describe, expect, test } from "bun:test";
import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ExtCodeField, ExtSecretField, ExtTextField, type ExtFieldProps } from "./fields.tsx";

const FIELDS: ReadonlyArray<[string, ComponentType<ExtFieldProps>]> = [
  ["text", ExtTextField],
  ["code", ExtCodeField],
  ["secret", ExtSecretField],
];
const noop = () => {};
const controlOf = (html: string): string => /<(?:input|textarea)[^>]*>/.exec(html)![0];
const attr = (tag: string, name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];

describe("every manager field", () => {
  for (const [name, Control] of FIELDS) {
    test(`${name}: a real label points at the control, with a generated id and with a given one`, () => {
      for (const id of [undefined, "ext-x"]) {
        const html = renderToStaticMarkup(<Control id={id} label="Server name" value="" onChange={noop} testId="f" />);
        const control = controlOf(html);
        expect(attr(control, "id")).toBeTruthy();
        if (id) expect(attr(control, "id")).toBe(id);
        expect(attr(/<label[^>]*>/.exec(html)![0], "for")).toBe(attr(control, "id"));
        expect(html).toContain("Server name</label>");
        expect(attr(control, "data-testid")).toBe("f");
        expect(attr(control, "aria-describedby")).toBeUndefined();
        expect(attr(control, "aria-invalid")).toBeUndefined();
      }
    });
    test(`${name}: help and error are named by the control, and the error is announced`, () => {
      const html = renderToStaticMarkup(<Control id="a" label="L" value="" onChange={noop} description="Help" error="Wrong" required locked />);
      const control = controlOf(html);
      expect(attr(control, "aria-describedby")).toBe("a-description a-error");
      expect(html).toMatch(/<p id="a-description"[^>]*>Help<\/p>/);
      expect(html).toMatch(/<p id="a-error" role="alert"[^>]*text-danger[^>]*>Wrong<\/p>/);
      expect(attr(control, "aria-invalid")).toBe("true");
      expect(attr(control, "aria-required")).toBe("true");
      expect(html).toContain("(required)");
      expect(control).toContain('readOnly=""');
      expect(control).not.toContain('disabled=""');
    });
    test(`${name}: a hidden label is still the control's label`, () => {
      const html = renderToStaticMarkup(<Control id="a" label="Value 1" value="" onChange={noop} hideLabel />);
      expect(html).toMatch(/<label[^>]*for="a"[^>]*sr-only[^>]*>Value 1<\/label>|<label[^>]*sr-only[^>]*for="a"[^>]*>Value 1<\/label>/);
    });
    test(`${name}: the text is exact: nothing corrects, capitalizes or autofills it, and there is no microphone`, () => {
      const html = renderToStaticMarkup(<Control label="L" value="my-server" onChange={noop} />);
      const control = controlOf(html);
      expect([attr(control, "autoCorrect"), attr(control, "autoCapitalize"), attr(control, "spellCheck"), attr(control, "autoComplete")]).toEqual(["off", "off", "false", "off"]);
      expect(html).toContain("my-server");
      expect(html).not.toContain("dictation");
    });
  }

  test("onChange gets the text, not the event", () => {
    for (const [name, Control] of FIELDS) {
      const got: string[] = [];
      // `wrap()` nests the control as Field > div > [label, control].
      const forward = Control as unknown as { render: (p: ExtFieldProps, ref: null) => React.ReactElement<any> };
      const Probe = () => {
        const tree = forward.render({ label: "L", value: "", onChange: (v) => got.push(v) }, null);
        tree.props.children[0].props.children[1].props.onChange({ target: { value: "typed" } });
        return tree;
      };
      renderToStaticMarkup(<Probe />);
      expect({ name, got }).toEqual({ name, got: ["typed"] });
    }
  });
});

describe("each kind", () => {
  test("text: a plain input by default, a search box on request", () => {
    const type = (t?: "text" | "search") => attr(controlOf(renderToStaticMarkup(<ExtTextField label="L" value="" onChange={noop} type={t} />)), "type");
    expect([type(), type("search")]).toEqual(["text", "search"]);
  });
  test("code: a fixed-width textarea with the rows it was given", () => {
    const control = controlOf(renderToStaticMarkup(<ExtCodeField label="L" value="" onChange={noop} rows={9} />));
    expect(control).toStartWith("<textarea");
    expect(attr(control, "rows")).toBe("9");
    expect(control).toContain("font-mono");
  });
  test("secret: never readable, and a saved one says that empty keeps it", () => {
    const fresh = controlOf(renderToStaticMarkup(<ExtSecretField label="L" value="" onChange={noop} placeholder="Paste a key" />));
    expect(attr(fresh, "type")).toBe("password");
    expect(attr(fresh, "placeholder")).toBe("Paste a key");
    const saved = controlOf(renderToStaticMarkup(<ExtSecretField label="L" value="" onChange={noop} placeholder="Paste a key" saved />));
    expect(attr(saved, "placeholder")).toBe("Saved. Leave empty to keep it.");
  });
  test("secret: a required one that is saved may stay empty, so it is not marked required", () => {
    const markup = (saved: boolean) => renderToStaticMarkup(<ExtSecretField label="L" value="" onChange={noop} required saved={saved} />);
    expect(attr(controlOf(markup(false)), "aria-required")).toBe("true");
    expect(markup(false)).toContain("(required)");
    expect(attr(controlOf(markup(true)), "aria-required")).toBeUndefined();
    expect(markup(true)).not.toContain("(required)");
  });
});
