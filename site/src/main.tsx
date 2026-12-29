import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource/instrument-serif";
import "./page.css";
import Call from "./demos/Call";
import Send from "./demos/Send";
import Sync from "./demos/Sync";

// The page is plain HTML; only the three demos are React.
const demos: Record<string, ComponentType> = { "demo-sync": Sync, "demo-call": Call, "demo-send": Send };

for (const [id, Demo] of Object.entries(demos)) {
  const el = document.getElementById(id);
  if (el)
    createRoot(el).render(
      <StrictMode>
        <Demo />
      </StrictMode>,
    );
}

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  const label = button.querySelector(".copy")!;
  let timer = 0;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy!);
      label.textContent = "Copied";
    } catch {
      // No clipboard access: select the command, ready for ⌘C.
      getSelection()?.selectAllChildren(button.querySelector("code")!);
      label.textContent = "Press ⌘C";
    }
    clearTimeout(timer);
    timer = window.setTimeout(() => (label.textContent = "Copy"), 1800);
  });
}
