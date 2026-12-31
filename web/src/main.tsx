import "@xyflow/react/dist/style.css";
import "./styles/tokens.css";
import "./styles/markdown.css";
import "./styles/app.css";
import { createRoot } from "react-dom/client";
import { live } from "./api/live.ts";
import { App } from "./App.tsx";
import { applyTheme, currentTheme } from "./theme.ts";

applyTheme(currentTheme());
live.connect();
createRoot(document.getElementById("root")!).render(<App />);
