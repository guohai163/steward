import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import logo from "../../docs/assets/steward-icon.svg?url";
import App from "./App";
import { LiveLogin } from "./live/login";
import { LiveWorkspace } from "./live/workspace";
import { StoreProvider } from "./store";
import "./styles.css";

function AuditMaintenance() {
  return (
    <main className="maintenance-page">
      <img src={logo} alt="Steward" width="64" height="64" />
      <h1>审计改造中</h1>
    </main>
  );
}

function StewardRoutes() {
  const { pathname } = window.location;
  if (pathname === "/demo" || pathname.startsWith("/demo/")) {
    return (
      <BrowserRouter basename="/demo">
        <StoreProvider>
          <App />
        </StoreProvider>
      </BrowserRouter>
    );
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<AuditMaintenance />} />
        <Route caseSensitive path="/login/:token" element={<LiveLogin />} />
        <Route caseSensitive path="/live/*" element={<LiveWorkspace />} />
      </Routes>
    </BrowserRouter>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <StewardRoutes />
  </React.StrictMode>,
);
