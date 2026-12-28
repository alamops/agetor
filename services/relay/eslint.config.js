// The repository's async rules (../../eslint.config.js) over this package, which has its own types: Cloudflare's for the source, Bun's for the tests.
import root from "../../eslint.config.js";

const [ignores, source, tests] = root;
const parsedWith = (project) => ({
  ...source.languageOptions,
  parserOptions: { project, tsconfigRootDir: import.meta.dirname },
});
const testFiles = ["src/**/*.test.ts", "test/**/*.ts", "scripts/**/*.ts"];

export default [
  ignores,
  { ...source, files: ["src/**/*.ts"], ignores: testFiles, languageOptions: parsedWith("./tsconfig.json") },
  { ...source, files: testFiles, languageOptions: parsedWith(["./tsconfig.test.json", "./tsconfig.json"]) },
  { ...tests, files: testFiles },
];
