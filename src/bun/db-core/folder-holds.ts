import path from "node:path";

/** Whether `dir` is `folder` or lies in it. Compared as text: nothing is opened. */
export const folderHolds = (folder: string, dir: string): boolean => {
  const rel = path.relative(folder, dir);
  return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
};
