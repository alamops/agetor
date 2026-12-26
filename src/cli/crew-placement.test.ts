import { expect, test } from "bun:test";
import path from "node:path";
import { crewForFolders, EARLIER_TASKS_ID } from "../shared/crew.ts";
import { defaultCrewFolder } from "./crew-placement.ts";
import type { Crew } from "../shared/crew.ts";

const dir = (...parts: string[]) => path.resolve(path.sep, "code", ...parts);
const crew = (id: string, folders: string[], archivedAt: number | null = null) =>
  ({ id, name: id, folders: folders.map((folder) => ({ path: folder, base: null })), archivedAt }) as Crew;

test("without a named folder, a project's task uses the folder the command runs in, else the only one", () => {
  const shop = crew("Shop", [dir("shop"), dir("shop", "api"), dir("..web")]);
  expect(defaultCrewFolder(shop, dir("shop"))).toBe(dir("shop"));
  expect(defaultCrewFolder(shop, dir("shop", "src"))).toBe(dir("shop"));
  expect(defaultCrewFolder(shop, dir("shop", "api", "src"))).toBe(dir("shop", "api"));
  expect(() => defaultCrewFolder(shop, dir("shop-old"))).toThrow(/several folders.*--workdir[^]*shop[^]*api/);
  // A folder whose name starts with two dots is not the parent folder.
  expect(defaultCrewFolder(crew("Code", [dir()]), dir("..web"))).toBe(dir());
  expect(defaultCrewFolder(crew("Api", [dir("api")]), dir("elsewhere"))).toBe(dir("api"));
  expect(() => defaultCrewFolder(crew("Empty", []), dir("api"))).toThrow(/no folders yet/);
});

test("a task that names only folders joins the one project that has them all", () => {
  const shop = crew("Shop", [dir("api"), dir("web")]);
  const web = crew("Web", [dir("web")]);
  const old = crew("Old", [dir("api")], 1);
  const all = [shop, web, old];
  expect(crewForFolders(all, [dir("api")])).toBe(shop);
  expect(crewForFolders(all, [dir("web"), dir("api")])).toBe(shop);
  expect(crewForFolders(all, [dir("web")])).toBeNull(); // two have it
  expect(crewForFolders(all, [dir("web")], shop.id)).toBe(shop); // and this one is open
  expect(crewForFolders(all, [dir("api"), dir("docs")])).toBeNull();
  expect(crewForFolders(all, [dir("api", "src")])).toBeNull();
  expect(crewForFolders(all, [])).toBeNull();
  // Earlier tasks has every folder that was ever used, so it is never the match, and while it is open the task goes there.
  const earlier = { ...crew("Earlier tasks", [dir("api"), dir("docs")]), id: EARLIER_TASKS_ID };
  expect(crewForFolders([...all, earlier], [dir("api")])).toBe(shop);
  expect(crewForFolders([...all, earlier], [dir("docs")])).toBeNull();
  expect(crewForFolders([...all, earlier], [dir("api")], EARLIER_TASKS_ID)).toBeNull();
});
