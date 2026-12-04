import tseslint from "typescript-eslint"

/**
 * 禁止用注释关闭 lint 规则。
 *
 * 规则被关掉就等于没有规则，所以这里直接报错，
 * 需要放宽的地方应该改代码本身。
 */
const noLintDisable = {
  meta: {
    type: "problem",
    docs: { description: "Disallow eslint-disable directives" },
    schema: [],
    messages: { forbidden: "禁止禁用 lint：{{ text }}" },
  },
  create(context) {
    return {
      Program(node) {
        for (const comment of context.sourceCode.getAllComments()) {
          if (/^\s*eslint-disable\b/.test(comment.value)) {
            context.report({
              node,
              messageId: "forbidden",
              data: { text: comment.value.trim() },
            })
          }
        }
      },
    }
  },
}

/**
 * 体积护栏：文件与函数的行数上限。
 *
 * 新写的文件按 500 行、函数按 150 行封顶。
 * 历史大文件按现状单独钉住：拆一个降一个，不给它们继续长大的余地。
 */
const sizeLimits = {
  "max-lines": ["error", { max: 500, skipBlankLines: true, skipComments: true }],
  "max-lines-per-function": ["error", { max: 150, skipBlankLines: true, skipComments: true }],
}

/** 历史大文件与巨型函数：上限按现状钉住，拆完一个就把这里的数字调低。 */
const legacySizeLimits = {
  "src/session/manager.ts": { "max-lines": 1700 },
  "src/config/fields.ts": { "max-lines": 780 },
  "src/naplink/render.ts": { "max-lines": 650 },
  "src/config/registry.ts": { "max-lines": 650, "max-lines-per-function": 200 },
  "src/tools/qq/send.ts": { "max-lines": 600, "max-lines-per-function": 540 },
  "src/runtime/build.ts": { "max-lines-per-function": 320 },
  "src/panel/api.ts": { "max-lines-per-function": 320 },
  "src/index.ts": { "max-lines-per-function": 270 },
  "src/runtime/message-router.ts": { "max-lines-per-function": 210 },
  "src/runtime/local.ts": { "max-lines-per-function": 200 },
  "src/panel/documents.ts": { "max-lines-per-function": 165 },
}

/** 把上限数字补成 eslint 的完整规则写法。 */
function limitRule(max) {
  return ["error", { max, skipBlankLines: true, skipComments: true }]
}

export default tseslint.config(
  {
    ignores: ["node_modules/**", "dist/**", "coverage/**", "web/**"],
  },
  ...tseslint.configs.recommended,
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    plugins: {
      local: { rules: { "no-lint-disable": noLintDisable } },
    },
    rules: {
      "local/no-lint-disable": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: sizeLimits,
  },
  ...Object.entries(legacySizeLimits).map(([file, limits]) => ({
    files: [file],
    rules: Object.fromEntries(Object.entries(limits).map(([rule, max]) => [rule, limitRule(max)])),
  })),
)
