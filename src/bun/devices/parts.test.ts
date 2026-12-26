// What is on a device's screen, and pointing at it.

import { expect, test } from "bun:test";
import { fromUprightGlass, onUprightGlass } from "./glass.ts";
import { androidParts, findPart, iosParts, PartPointer, type Parts, whatOf } from "./parts.ts";

const PHONE = { width: 360, height: 800 };
const node = (type: string, bounds: string, more = "", inside = "") => `<node class="${type}" package="com.acme" bounds="${bounds}" ${more}>${inside}</node>`;
const XML = `<?xml version='1.0'?><hierarchy rotation="0">
${node("android.widget.FrameLayout", "[0,0][720,1600]", "", [
  node("android.widget.ScrollView", "[0,0][720,1400]", 'resource-id="com.acme:id/cart"', [
    node("android.view.View", "[40,200][680,320]", 'clickable="true" resource-id="com.acme:id/pay"', '<node class="android.widget.TextView" text="Pay &amp; go &#128512;" bounds="[200,230][500,290]" />'),
    '<node class="android.widget.CheckBox" content-desc="Remember me" checked="true" enabled="false" bounds="[40,400][100,460]" />',
    '<node class="android.widget.TextView" text="Far below" bounds="[0,1700][700,1800]" />',
  ].join("")),
  '<node class="android.widget.EditText" text="secret@acme.test" hint="Mail" bounds="[40,1420][680,1500]" />',
].join(""))}
<node class="android.widget.FrameLayout" package="com.android.systemui" bounds="[0,0][720,60]" /></hierarchy>`;

const screenOf = (parts: Parts, size = PHONE) => {
  let reads = 0;
  return { screen: { size, parts: async () => (reads++, parts) }, reads: () => reads };
};

test("Android's own words for a screen become its parts, in points", () => {
  const { app, all } = androidParts(XML, 2, PHONE);
  expect(app).toBe("com.acme");
  expect(all).toHaveLength(2);
  const [scroll, field] = all[0]!.children;
  expect(scroll!.children.map(whatOf)).toEqual(['button "Pay & go 😀"', 'checkbox "Remember me"']);
  expect(scroll!.children[0]!.rect).toEqual({ x: 20, y: 100, width: 320, height: 60 });
  expect(scroll!.children[1]!.state).toEqual(["disabled", "checked"]);
  // Not what is in it.
  expect(field).toMatchObject({ kind: "field", label: "Mail", typed: true });
  expect(androidParts("ERROR: could not get idle state.", 2, PHONE)).toEqual({ app: "", all: [] });
});

test("what is pointed at is the smallest there, and the arrows go around it", async () => {
  const { screen, reads } = screenOf(androidParts(XML, 2, PHONE));
  const p = new PartPointer(screen, "Pixel 9, Android 16");
  expect(await p.point(120, 130)).toEqual({ what: 'text "Pay & go 😀"', rect: { x: 100, y: 115, width: 150, height: 30 } });
  expect((await p.step("out"))?.what).toBe('button "Pay & go 😀"');
  expect((await p.step("next"))?.what).toBe('checkbox "Remember me"');
  expect((await p.step("previous"))?.what).toBe('button "Pay & go 😀"');
  expect(await p.pick(null)).toEqual({
    rect: { x: 20, y: 100, width: 320, height: 60 },
    spot: {
      url: "", title: "", width: 360, height: 800, what: 'button "Pay & go 😀"', device: "Pixel 9, Android 16", app: "com.acme",
      lines: ["Name in the code: com.acme:id/pay", "Kind: android.view.View", "In: scrolling area cart", "Box: 320x60 at 20,100"],
    },
    picture: null,
    hide: [{ x: 20, y: 710, width: 320, height: 40 }],
  });
  expect((await p.pick({ x: 0, y: 90, width: 360, height: 160 }))?.spot).toMatchObject({
    what: "an area", lines: ["Box: 360x160 at 0,90", 'Shows: button "Pay & go 😀", text "Pay & go 😀", checkbox "Remember me"', "In: scrolling area cart"],
  });
  expect(JSON.stringify(await p.pick({ x: 30, y: 720 }))).not.toContain("secret");
  expect(reads()).toBe(1);
  p.forget();
  await p.point(1, 1);
  expect(reads()).toBe(2);
});

test("a screen that says nothing about itself still takes a comment", async () => {
  const p = new PartPointer({ size: PHONE, parts: () => Promise.reject(new Error("no")) }, "Pixel 9");
  expect(await p.point(10, 10).catch(() => null)).toBeNull();
  expect(await p.pick({ x: 100, y: 200 })).toMatchObject({ rect: { x: 78, y: 178, width: 44, height: 44 }, spot: { what: "a place on the screen", app: "" }, hide: [] });
  expect(await p.pick(null)).toBeNull();
});

test("an iPhone's parts are where they are seen, also when the app did not turn with it", () => {
  const app = (width: number, height: number) => [{ type: "Application", AXLabel: "Shop", frame: { x: 0, y: 0, width, height }, children: [
    { type: "Button", AXLabel: "Pay", AXUniqueId: "pay", frame: { x: 10, y: 100, width: 80, height: 40 }, children: [] },
    { type: "SecureTextField", AXLabel: "Password", AXValue: "hunter2", frame: { x: 10, y: 200, width: 80, height: 40 }, children: [] },
    { type: "CheckBox", AXLabel: "Dark", AXValue: "1", frame: { x: 10, y: 300, width: 80, height: 40 }, children: [] },
  ] }];
  const upright = iosParts(app(400, 800), "com.acme", { width: 400, height: 800 }).all[0]!.children;
  expect(upright.map((p) => [whatOf(p), p.typed, p.state])).toEqual([['button "Pay"', false, []], ['field "Password"', true, []], ['switch "Dark"', false, ["on"]]]);
  const side = { width: 800, height: 400 };
  const turned = (o: "landscape_left" | "landscape_right") => iosParts(app(400, 800), "", side, (r) => fromUprightGlass(r, side, o)).all;
  for (const o of ["landscape_left", "landscape_right"] as const) {
    const pay = turned(o)[0]!.children[0]!;
    // Its middle on the screen is its middle on the glass.
    const at = onUprightGlass((pay.rect.x + pay.rect.width / 2) / 800, (pay.rect.y + pay.rect.height / 2) / 400, o);
    expect([at.x * 400, at.y * 800].map(Math.round)).toEqual([50, 120]);
    expect(whatOf(findPart(turned(o), { x: pay.rect.x + 1, y: pay.rect.y + 1 })!.at(-1)!)).toBe('button "Pay"');
  }
  expect(iosParts(app(800, 400), "", side).all[0]!.children[0]!.rect.x).toBe(10);
  // Across on a phone that stands: nobody says which way.
  expect(iosParts(app(800, 400), "", { width: 400, height: 800 }).all).toEqual([]);
  expect(iosParts({ error: "ax_unavailable" }, "", side).all).toEqual([]);
});
