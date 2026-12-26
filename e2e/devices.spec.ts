import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect, type E2EBackend, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { canPlantDevices, plantAndroid, plantIos } from "../src/test-devices.ts";

/**
 * Phones in the browser panel (docs/architecture/devices.md), over stand-ins
 * for Google's emulator and Xcode: each has a red button that turns green.
 */

const folder = path.join(os.tmpdir(), `agetor-devices-${process.pid}`);
const android = canPlantDevices ? plantAndroid(folder) : null;
const ios = canPlantDevices ? plantIos(path.join(folder, "ios")) : null;

const tabs = (page: Page) => page.getByTestId("browser-tab");
const glass = (page: Page) => page.getByTestId("browser-page");

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(backend.apiBase + route, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return (await res.json()) as T;
}

/** The color of the picture at a point of the phone. */
const colorAt = (page: Page, x: number, y: number) =>
  glass(page).evaluate((c: HTMLCanvasElement, [px, py]) => [...c.getContext("2d")!.getImageData(Math.round((px! / parseFloat(c.style.width)) * c.width), Math.round((py! / parseFloat(c.style.height)) * c.height), 1, 1).data].slice(0, 3).join(), [x, y]);
const RED = "200,40,40";
const GREEN = "20,160,60";

/** A task with its browser open. */
async function openTask(page: Page, freshBackend: E2EBackend, started = false): Promise<void> {
  const workdir = path.join(freshBackend.dataDir, "e2e-folders", "app");
  mkdirSync(workdir, { recursive: true });
  const { id } = await call<{ id: string }>(freshBackend, "POST", "/tasks", { title: "Build the app", prompt: "p", workdir, isolation: "none" });
  if (started) await call(freshBackend, "POST", `/tasks/${id}/start`);
  await gotoApp(page, freshBackend.bootBase);
  await page.getByTestId("project-row").filter({ hasText: "Earlier tasks" }).click();
  await page.locator(`[data-task-id="${id}"]`).first().click();
  await page.getByTestId("task-panel-header").getByTestId("browser-toggle").click();
}

const shot = (page: Page, name: string) => (process.env.SHOT_DIR ? page.screenshot({ path: `${process.env.SHOT_DIR}/devices-${name}.png` }) : undefined);

test.describe("A phone in the app", () => {
  test.skip(!android, "the stand-ins are shell scripts");
  test.use({ backendEnv: android && ios ? { ...android.env, ...ios.env, AGETOR_E2E_HARNESS_SEAMS: "1" } : {} });

  test("an Android device beside a task: it starts, is tapped, typed on and turned", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);

    const list = page.getByTestId("device-list");
    await expect(list.getByRole("region", { name: "Android" }).getByTestId("device-open")).toHaveText(["Broken PhoneAndroid 14", "Test PhoneAndroid 16"]);
    await shot(page, "list");
    await list.getByTestId("device-open").filter({ hasText: "Test Phone" }).click();
    await expect(tabs(page)).toHaveText(["Test Phone"]);
    await expect(glass(page)).toBeVisible();
    await expect(page.getByTestId("device-home")).not.toHaveAttribute("aria-disabled", "true");
    await expect(page.getByTestId("browser-address")).toHaveCount(0);

    await expect.poll(() => colorAt(page, 100, 150)).toBe(RED);
    await shot(page, "phone");
    const scale = await glass(page).evaluate((c: HTMLCanvasElement) => c.getBoundingClientRect().width / parseFloat(c.style.width));
    await glass(page).click({ position: { x: 100 * scale, y: 150 * scale }, force: true });
    await expect.poll(() => colorAt(page, 100, 150)).toBe(GREEN);
    await page.keyboard.type("hi");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("browser-panel")).toBeVisible();
    await page.getByTestId("device-recents").click();
    await expect.poll(() => android!.done().slice(-4)).toEqual(["text h", "text i", "keyevent 4", "keyevent 187"]);

    await page.getByTestId("device-turn").click();
    // The button is where it is on the glass: now at the bottom left.
    await expect.poll(() => colorAt(page, 150, 260)).toBe(GREEN);
    await shot(page, "turned");
    await page.getByRole("button", { name: "Turn it upright" }).click();
    await expect.poll(() => colorAt(page, 100, 150)).toBe(GREEN);
    expect(scale).toBeGreaterThan(0.3);

    // Another one in the same tab, which says why it can't.
    await page.getByTestId("device-picker").click();
    await page.getByRole("menuitemradio", { name: /Broken Phone/ }).click();
    await expect(page.getByTestId("browser-problem")).toContainText("Not enough space to create userdata partition.");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("browser-problem")).toContainText("Not enough space");
    await shot(page, "broken");

    // It is still there after the app was closed.
    await page.waitForTimeout(700);
    await page.reload();
    await page.getByText("Build the app").first().click();
    await page.getByTestId("task-panel-header").getByTestId("browser-toggle").click();
    await expect(tabs(page)).toHaveText(["Broken Phone"]);
  });

  test("an iPhone: the program that shows it is asked for, then it is tapped, typed on and turned", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);
    const list = page.getByTestId("device-list");
    await expect(list.getByRole("region", { name: "iPhone and iPad" }).getByTestId("device-open")).toHaveText(["Test iPhoneiOS 26.5", "Broken iPhoneiOS 18.6"]);
    await list.getByTestId("device-open").filter({ hasText: "Test iPhone" }).click();
    await expect(page.getByTestId("browser-problem")).toContainText("One more program for iPhones");
    await shot(page, "tool");
    expect(ios!.done()).toEqual([]);
    ios!.plantTool(freshBackend.dataDir);
    await page.getByRole("button", { name: "Download serve-sim" }).click();

    await expect(glass(page)).toBeVisible();
    await expect.poll(() => colorAt(page, 200, 250)).toBe(RED);
    await expect(page.getByTestId("device-back")).toHaveCount(0);
    const scale = await glass(page).evaluate((c: HTMLCanvasElement) => c.getBoundingClientRect().width / parseFloat(c.style.width));
    await glass(page).click({ position: { x: 200 * scale, y: 250 * scale } });
    await expect.poll(() => colorAt(page, 200, 250)).toBe(GREEN);
    await shot(page, "iphone");
    await page.keyboard.type("h");
    await page.getByTestId("device-home").click();
    await expect.poll(() => ios!.done().slice(-3)).toEqual(["down b", "up b", "button home"]);

    // The picture comes as if it still stood. Here it is turned as the phone is.
    await page.getByTestId("device-turn").click();
    await expect.poll(() => colorAt(page, 550, 200)).toBe(GREEN);
    await expect.poll(() => colorAt(page, 200, 250)).not.toBe(GREEN);
    await shot(page, "iphone-turned");
    await page.getByRole("button", { name: "Turn it upright" }).click();
    await expect.poll(() => colorAt(page, 200, 250)).toBe(GREEN);
  });

  test("a comment on a part of an app goes to the agent with its picture", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend, true);
    await page.getByTestId("device-open").filter({ hasText: "Test Phone" }).click();
    await expect(page.getByTestId("device-home")).not.toHaveAttribute("aria-disabled", "true");
    await page.getByTestId("page-comment-button").click();
    const layer = page.getByTestId("page-comment");
    const spot = page.getByTestId("page-comment-spot");
    const field = page.getByTestId("page-comment-box").getByTestId("reply-input");
    // The phone is drawn smaller than it is. A point of it is one all the same.
    const scale = await glass(page).evaluate((c: HTMLCanvasElement) => c.getBoundingClientRect().width / parseFloat(c.style.width));
    expect(scale).toBeLessThan(1);
    await layer.hover({ position: { x: 150 * scale, y: 150 * scale } });
    await expect(spot).toHaveText('text "Pay $54.00"');
    await page.keyboard.press("ArrowUp");
    await expect(spot).toHaveText('button "Pay $54.00"');
    await page.keyboard.press("Enter");
    await expect(field).toBeFocused();
    // Around the red button, where it is drawn.
    const [lit, screen] = [(await spot.boundingBox())!, (await glass(page).boundingBox())!];
    expect(Math.abs(lit.x - screen.x - 50 * scale)).toBeLessThan(4);
    expect(Math.abs(lit.width - 200 * scale)).toBeLessThan(6);
    await field.fill("Make it green");
    await shot(page, "comment");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page.getByTestId("reply-card")).toContainText('On button "Pay $54.00", Test Phone, Android 16');

    // What somebody typed is not told.
    await layer.click({ position: { x: 150 * scale, y: 525 * scale } });
    await expect(spot).toHaveText('field "Name"');
    await field.fill("Wider");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page.getByTestId("reply-card")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(layer).toHaveCount(0);
    await page.getByPlaceholder(/message|follow/i).last().press("Enter");
    const messages = page.getByTestId("page-comment-block");
    await expect(messages).toHaveCount(2);
    await messages.first().getByRole("button").click();
    await expect(messages.first()).toContainText("Name in the code: com.acme.shop:id/pay");
    await expect(page.getByText(/fake response to:[\s\S]*device="Test Phone, Android 16" app="com.acme.shop" screen="360x800" picture="page-comment-/)).toBeVisible();
    await expect(page.getByText("Ann Lee")).toHaveCount(0);
    // Nor is it in the picture, where there is a line around what is meant.
    const saved = readdirSync(freshBackend.dataDir, { recursive: true, encoding: "utf8" }).filter((f) => /page-comment.*\.png$/.test(f));
    expect(saved).toHaveLength(2);
    const colors = await page.evaluate(async (png) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const c = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      c.drawImage(image, 0, 0);
      const by = image.width / 360;
      return [[180, 525], [150, 150]].map(([x, y]) => [...c.getImageData(Math.round(x! * by), Math.round(y! * by), 1, 1).data].slice(0, 3).join());
    }, readFileSync(path.join(freshBackend.dataDir, saved[0]!)).toString("base64"));
    expect(colors).toEqual(["136,136,136", RED]);
    await shot(page, "commented");
  });

  test("a project has a device it uses, and one is set, made fresh and counted", async ({ page, freshBackend }) => {
    const crew = await call<{ id: string; name: string }>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [] });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("project-row").filter({ hasText: crew.name }).click();
    await page.getByTestId("browser-toggle").click();
    const androids = page.getByTestId("device-list").getByRole("region", { name: "Android" }).getByTestId("device-open");
    const ready = () => expect(page.getByTestId("device-home")).not.toHaveAttribute("aria-disabled", "true");
    await androids.filter({ hasText: "Test Phone" }).click();
    await ready();
    await page.getByTestId("device-picker").click();
    await shot(page, "menu");
    await page.getByRole("menuitem", { name: "Use Test Phone in this project" }).click();
    await expect.poll(async () => (await call<{ devices: unknown }>(freshBackend, "GET", `/crews/${crew.id}`)).devices).toEqual({ android: "android:Test_Phone" });

    // As its apps have to look right: dark, with large text, somewhere else.
    await page.getByTestId("device-settings").click();
    const panel = page.getByTestId("device-settings-panel");
    const dark = panel.getByRole("switch", { name: "Dark mode" });
    await expect(dark).not.toBeChecked();
    await dark.click();
    await expect(dark).toBeChecked();
    await panel.getByRole("radio", { name: "Largest" }).click();
    await expect(panel.getByRole("radio", { name: "Largest" })).toBeChecked();
    const place = page.getByTestId("device-place");
    await place.fill("Paris");
    await expect(panel).toContainText("Write it as latitude, longitude.");
    await place.fill("48.8584, 2.2945");
    await place.press("Enter");
    await expect.poll(() => android!.done().slice(-3)).toEqual(["cmd uimode night yes", "settings put system font_scale 2", "at 48.8584,2.2945"]);
    await shot(page, "settings");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("browser-panel")).toBeVisible();

    // The project's comes first, and a limit is kept.
    await page.getByTestId("browser-new-tab").click();
    await expect(androids).toHaveText(["Test PhoneDefaultRunningAndroid 16", "Broken PhoneAndroid 14"]);
    await expect(page.getByTestId("devices-running")).toHaveText("1 runs for Agetor");
    await page.getByTestId("device-limit-trigger").click();
    await page.getByTestId("device-limit-option").filter({ hasText: /^1$/ }).click();
    await expect(page.getByTestId("device-limit-trigger")).toHaveText("1");
    await shot(page, "default");
    await page.getByRole("button", { name: "Fresh Test Phone" }).click();
    await expect(page.getByTestId("browser-problem")).toContainText("A device runs already");
    await expect(tabs(page)).toHaveText(["Test Phone", "Fresh Test Phone"]);
    await page.getByRole("button", { name: "Close Test Phone" }).click();
    await page.getByRole("button", { name: "Try again" }).click();
    await ready();
    expect(android!.done().filter((l) => l.startsWith("started")).at(-1)).toContain("-avd Test_Phone-fresh-");
  });
});
