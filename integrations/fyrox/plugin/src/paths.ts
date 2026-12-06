import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const packageRoot = fileURLToPath(new URL("..", import.meta.url))
export const methodsDir = join(packageRoot, "methods")

export const panelDir = join(packageRoot, "panel")
