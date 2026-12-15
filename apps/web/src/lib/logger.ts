import "server-only";
import { createLogger, type Logger } from "@forge/shared";
import { serverEnv } from "./env";

let root: Logger | undefined;

export function logger(): Logger {
  root ??= createLogger({ level: serverEnv().LOG_LEVEL, base: { service: "forge-web" } });
  return root;
}
