import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthProvider } from "./auth";
import { ToastProvider } from "./ui";
import { applyStoredTheme } from "./theme";
import "./styles/base.css";
import "./styles/layout.css";
import "./styles/ui.css";

applyStoredTheme();

// 路由由 App 里的 data router（basename /admin）提供。
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider>
      <ToastProvider>
        <App />
      </ToastProvider>
    </AuthProvider>
  </StrictMode>
);
