// What an agent can do on the phones and tablets of the app
// (docs/architecture/devices.md#agents): the names of its tools and the words
// for them. Their arguments are in `src/bun/devices/agent-tools.ts`.
// Free of imports from either side.

export const DEVICE_TOOLS = {
  open: {
    name: "device_open",
    description:
      "Start an iPhone or iPad simulator, or an Android emulator, and open an app on it: one you built, by its .app or .apk, or one that is installed. Answers with what is on the screen. "
      + "Use it to check your own work on a phone app before you say it is done. The user can watch, beside this conversation.",
  },
  look: {
    name: "device_look",
    description:
      "Look at a device that is open: what is on its screen in words, a picture of it, or the log of the app. "
      + "Pictures can be taken in light and dark, with small and large text, and of several devices at once, side by side. They stay with the task for the user.",
  },
  act: {
    name: "device_act",
    description:
      "Do things on a device that is open like a person would: tap, hold, type, scroll, swipe, go back, turn it, answer its questions, change its settings, wait. "
      + "Takes several steps, done in order until one fails. Answers with what is on the screen afterwards.",
  },
  record: {
    name: "device_record",
    description:
      "Make a video of a device for the user: start it, do things with device_act, and stop it. "
      + "Use it when the user asks for one, or when something moves or takes several steps and pictures don't show it.",
  },
  comment: {
    name: "device_comment",
    description:
      "Leave a comment on a part of an app, for the agent that works on it next. Use it when you review what another agent built: "
      + "one comment for each thing to change, on the part it is about. That agent gets your words, the part, its name in the code and a picture.",
  },
} as const;

/** `comment` is only for the steps of a pipeline and their helpers, as in the browser. */
export const deviceToolNames = (inPipeline: boolean): string[] => Object.values(DEVICE_TOOLS).filter((t) => inPipeline || t !== DEVICE_TOOLS.comment).map((t) => t.name);
