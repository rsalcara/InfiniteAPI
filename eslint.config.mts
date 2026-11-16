import { defineConfig, globalIgnores } from "eslint/config";
import prettier from "eslint-plugin-prettier";
import path from "node:path";
import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import { FlatCompat } from "@eslint/eslintrc";
import base from "@whiskeysockets/eslint-config";


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const compat = new FlatCompat({
    baseDirectory: __dirname,
    recommendedConfig: js.configs.recommended,
    allConfig: js.configs.all
});

export default defineConfig([globalIgnores([
    "src/Tests/*",
    "**/lib",
    "**/coverage",
    "**/*.lock",
    "**/.eslintrc.json",
    "src/WABinary/index.ts",
    "**/WAProto",
    "Example/Example.ts",
    "**/docs",
    "**/proto-extract",
    "src/Voip/assets/**",
]),
...base,
{
    extends: [
      ...compat.extends("plugin:prettier/recommended"),
 		],


    plugins: {
        prettier,
    },

    languageOptions: {
        ecmaVersion: 5,
        sourceType: "module",

        parserOptions: {
            project: "./tsconfig.json",
        },
    },

    rules: {
        camelcase: "off",
        indent: "off",

        // eslint 10 counts block nesting more strictly than 9 did, so pre-existing
        // code the shared config's `max-depth: ["error", 4]` passed under eslint 9
        // now reports depths up to 8. This wave only bumps dependencies (no
        // refactoring), so the inherited rule is downgraded to a warning here —
        // matching how this config already relaxes other shared-config rules — to
        // keep the eslint 9 outcome (no blocking max-depth errors).
        "max-depth": "warn",

        "@typescript-eslint/no-explicit-any": ["warn", {
            ignoreRestArgs: true,
        }],

        "@typescript-eslint/no-inferrable-types": ["warn"],
        "@typescript-eslint/no-redundant-type-constituents": ["warn"],
        "@typescript-eslint/no-unnecessary-type-assertion": ["warn"],
        "no-restricted-syntax": "off",
        "keyword-spacing": "off",
        "implicit-arrow-linebreak": ["off"],

        "space-before-function-paren": ["error", {
            anonymous: "always",
            named: "never",
            asyncArrow: "always",
        }],
        "@typescript-eslint/no-floating-promises": "warn",
        "@typescript-eslint/no-unused-vars": ["error", {
            caughtErrors: "none",
        }],
    },
},
{
    // src/Voip wraps the WhatsApp Web VoIP loader/worker bundle. Several
    // files contain code-shaped-after the original WA Web bundle (Babel
    // helpers, callback dictionaries) where `x == null` is the idiomatic
    // null-OR-undefined check. Allow it ONLY for null-comparisons; other
    // eqeqeq cases still error.
    files: ["src/Voip/**/*.ts"],
    rules: {
        "eqeqeq": ["error", "always", { "null": "ignore" }],
        "@typescript-eslint/no-unused-vars": ["error", {
            args: "all",
            argsIgnorePattern: "^_",
            varsIgnorePattern: "^_",
            caughtErrors: "none",
        }],
    },
}]);
