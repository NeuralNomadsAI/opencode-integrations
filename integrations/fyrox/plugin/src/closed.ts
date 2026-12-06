import { crashWatch } from "./kit.ts"

export const { crashReport, closedMessage, silentMessage } = crashWatch({
  appName: "Fyrox",
  app: "fyrox",
  part: "OpenCode Link",
  isReport: () => false,
})
