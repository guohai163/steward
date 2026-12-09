import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import App from "./App";
import { LiveWorkspace } from "./live/workspace";
import { StoreProvider } from "./store";
import "./styles.css";
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/live/*" element={<LiveWorkspace />} />
        <Route
          path="*"
          element={
            <StoreProvider>
              <App />
            </StoreProvider>
          }
        />
      </Routes>
    </BrowserRouter>
  </React.StrictMode>,
);
