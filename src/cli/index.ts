import { defineCommand, runMain as citty } from "citty";
import { commandTree } from "./commands/_tree.js";
import { VERSION } from "../core/version.js";

const main = defineCommand({
  meta: {
    name: "restaurant",
    version: VERSION,
    description:
      "Pluggable CLI for booking restaurant reservations across Resy, OpenTable, Tock, and other providers",
  },
  subCommands: commandTree,
});

export async function runMain(): Promise<void> {
  await citty(main);
}
