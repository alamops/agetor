// What an agent can do on the phones and tablets of the app
// (docs/architecture/devices.md#agents): the names of its tools and the words
// for them. Their arguments are in `src/bun/devices/agent-tools.ts`.
// Free of imports from either side.

export const DEVICE_TOOLS = {
  open: {
    name: "device_open",
    description:
      "Start an iPhone or iPad simulator, or an Android emulator, and open an app on it: one you built, by its .app or .apk, or one that is installed. Answers with what is on the screen. "
      + "Use it to check your own work on a phone app before you say it is done. The user can watch, beside this conversation. "
      + "Use it also when you need a device for adb, simctl, Gradle or a test in your shell, rather than starting one there: its answer has the serial or id for them.",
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

/**
 * Told to the agent of a task when it connects. Some harnesses show an agent only
 * the names of its tools until it looks for one, and it would start an emulator in its shell.
 */
export const DEVICE_INSTRUCTIONS =
  `When you need a phone or tablet, an iOS simulator or an Android emulator, start it with \`${DEVICE_TOOLS.open.name}\`, and not in your shell with \`emulator\`, \`simctl boot\`, \`open -a Simulator\` or a script that does so. `
  + "An emulator that is started in a shell opens a window on top of what the user does, and can't be shown beside this conversation. "
  + `\`${DEVICE_TOOLS.open.name}\` opens the phones and tablets that are set up on this computer, by their names, also one you made yourself with \`avdmanager\` or \`simctl create\`. `
  + "Its answer has the serial or id of the device, for adb, simctl, Gradle and tests in your shell. If the device is gone later, call it again: the serial can be another one then. "
  + "Only for what it can't do, such as an option of the emulator, a watch, a television or a car, use your shell, and then always `emulator -no-window`. "
  + `If these tools are not in your tool list, search your tools for \`${DEVICE_TOOLS.open.name}\`.`;

/** `comment` is only for the steps of a pipeline and their helpers, as in the browser. */
export const deviceToolNames = (inPipeline: boolean): string[] => Object.values(DEVICE_TOOLS).filter((t) => inPipeline || t !== DEVICE_TOOLS.comment).map((t) => t.name);
