import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { toolPolicyExampleJson } from "../src/tools/policy"

const target = join(import.meta.dirname, "..", "tool-profiles.example.json")
writeFileSync(target, toolPolicyExampleJson(), "utf8")
console.log(`已写入 ${target}`)
