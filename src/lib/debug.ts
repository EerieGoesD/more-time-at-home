import { invoke, isTauri } from "@tauri-apps/api/core";

// Writes one line to the Debug log. Nothing is kept unless Debug is ticked in
// Settings (the Rust side checks), and nothing here ever throws.
export function dlog(level: "INFO" | "WARN" | "ERROR" | "TRACE", source: string, message: string) {
  if (!isTauri()) return;
  invoke("debug_line", { level, source, message }).catch(() => {});
}
