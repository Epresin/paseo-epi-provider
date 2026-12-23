import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createEpiProvider } from "./server/provider.js";

export default function contribute(server: Pick<PluginServerContext, "registerProvider">) {
  server.registerProvider(createEpiProvider());
  return () => {};
}
