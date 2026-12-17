// ESLint (dev only). Run: npm run lint
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["reference/**", "dist/**", "build/**", "node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended.map((config) => ({ ...config, files: ["src/**/*.ts"] })),
  {
    // The extension: ES modules, bundled per entry point by tools/build.js.
    files: ["src/**/*.ts"],
    languageOptions: {
      sourceType: "module",
      globals: { ...globals.browser, ...globals.serviceworker, chrome: "readonly" },
    },
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["error", { caughtErrors: "none", argsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    files: ["tests/**/*.js", "tools/**/*.js", "eslint.config.js"],
    languageOptions: { sourceType: "module", globals: globals.node },
    rules: { "no-unused-vars": ["error", { caughtErrors: "none" }] },
  },
  {
    rules: { eqeqeq: ["error", "always", { null: "ignore" }] },
  },
];
