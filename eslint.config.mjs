import { globalIgnores } from "eslint/config";
import next from "eslint-config-next";

const config = [
  ...next,
  {
    rules: {
      // Existing data-loading effects intentionally synchronize state. Keep the
      // pre-existing lint contract while the React 19 compiler rules are adopted.
      "react-hooks/set-state-in-effect": "off",
    },
  },
  globalIgnores([
    ".next/**",
    "node_modules/**",
    "out/**",
    "build/**",
    "dist/**",
    "coverage/**",
    "test-results/**",
    "next-env.d.ts",
    "*.tsbuildinfo",
  ]),
];

export default config;