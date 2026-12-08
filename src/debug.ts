// The Debug window (user-experience.txt section 7, tauri_ui.txt 12b): the log
// of this run and the previous one, with Detailed, Copy, Export and Clear All.
import "./App.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const report = $("report");
const btnDetail = $("btnDetail");
let detailed = false;
let text = "";

// The theme follows the main window.
window.addEventListener("storage", e => {
  if (e.key === "moretimeathome.theme") {
    document.documentElement.setAttribute("data-theme", e.newValue === "light" ? "light" : "dark");
  }
});

function setLabel(btn: HTMLElement, word: string, done = false) {
  const lbl = btn.querySelector(".lbl") as HTMLElement;
  lbl.textContent = word;
  lbl.classList.remove("swap");
  void lbl.offsetWidth;
  lbl.classList.add("swap");
  btn.classList.toggle("done", done);
}

function flash(btn: HTMLElement, word: string, back: string) {
  setLabel(btn, word, true);
  setTimeout(() => setLabel(btn, back), 2500);
}

async function refresh() {
  if (!isTauri()) {
    report.textContent = "The Debug report is only available in the app.";
    return;
  }
  try {
    const raw = await invoke<string>("debug_report");
    // Detailed shows every line; otherwise the repeated calls and the
    // window's heartbeat are left out.
    const lines = raw.split("\n").filter(l => detailed || !/\bTRACE\b/.test(l));
    text = lines.join("\n");
    const atBottom = report.scrollTop + report.clientHeight >= report.scrollHeight - 4;
    report.textContent = text;
    if (atBottom) report.scrollTop = report.scrollHeight;
  } catch (e) {
    report.textContent = `The report could not be read. ${e}`;
  }
}

btnDetail.addEventListener("click", () => {
  detailed = !detailed;
  btnDetail.setAttribute("aria-pressed", String(detailed));
  void refresh();
});

$("btnCopy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(text);
    flash($("btnCopy"), "Copied", "Copy");
  } catch {
    flash($("btnCopy"), "Not Copied", "Copy");
  }
});

$("btnExport").addEventListener("click", async () => {
  const path = await save({ defaultPath: "MoreTimeAtHome-debug.txt", filters: [{ name: "Text", extensions: ["txt"] }] });
  if (!path) return;
  try {
    await writeTextFile(path, text);
    flash($("btnExport"), "Exported", "Export");
  } catch {
    flash($("btnExport"), "Not Saved", "Export");
  }
});

// Clear All asks first and names how many lines go.
const ask = $("clearAsk");
const closeAsk = () => { ask.hidden = true; };
$("btnClear").addEventListener("click", async () => {
  const n = isTauri() ? await invoke<number>("debug_line_count").catch(() => 0) : 0;
  $("clearTitle").textContent = `Clear all ${n} ${n === 1 ? "line" : "lines"}?`;
  ask.hidden = false;
  ($("clearCancel") as HTMLButtonElement).focus();
});
$("clearCancel").addEventListener("click", closeAsk);
ask.addEventListener("click", e => { if (e.target === ask) closeAsk(); });
document.addEventListener("keydown", e => { if (e.key === "Escape") closeAsk(); });
$("clearGo").addEventListener("click", async () => {
  if (isTauri()) await invoke("debug_clear").catch(() => {});
  closeAsk();
  void refresh();
});

void refresh();
setInterval(refresh, 2000);
