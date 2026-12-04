import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "./index.css";
import App from "./App";
import { ConfirmProvider } from "@/components/ui/confirm";
import { installBackspaceNavigationGuard } from "@/lib/backspace-navigation";

installBackspaceNavigationGuard();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ConfirmProvider>
      <App />
    </ConfirmProvider>
  </StrictMode>,
);
