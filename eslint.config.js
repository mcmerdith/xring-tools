// ESLint (dev only). Run: npm run lint
"use strict";

const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  { ignores: ["reference/**", "dist/**", "node_modules/**"] },
  js.configs.recommended,
  {
    // The extension: classic scripts sharing the XRT namespace (see src/shared/xrt.js).
    files: ["src/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.serviceworker,
        chrome: "readonly",
        XRT: "readonly",
        module: "readonly", // shared files also export for the Node tests
      },
    },
  },
  {
    files: ["tests/**/*.js", "tools/**/*.js", "eslint.config.js"],
    languageOptions: { sourceType: "commonjs", globals: globals.node },
  },
  {
    rules: {
      "no-unused-vars": ["error", { caughtErrors: "none" }],
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
];
