/** A new Android device sets itself up behind its first screen, and its apps answer too slowly for as long. Its load then. */
export async function settled(shell: { run(command: string): Promise<string> }, meanwhile: () => Promise<unknown> = async () => {}): Promise<number> {
  const load = async () => Number.parseFloat(await shell.run("cat /proc/loadavg"));
  for (const end = Date.now() + 240_000; Date.now() < end && !((await load()) < 3); await Bun.sleep(5000)) await meanwhile();
  return load();
}
