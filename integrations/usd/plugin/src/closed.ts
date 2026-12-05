import { crashWatch } from "./kit.ts"

export const { crashReport, closedMessage, silentMessage } = crashWatch({
  appName: "USD RTX",
  app: "usd",
  part: "usd-previs",
  isReport: () => false,
})
