import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { service, sessionKey, storageKey } from "./service";
import type { Database } from "./types";
interface AppStore {
  db: Database;
  userId: string | null;
  setUserId: (id: string | null) => void;
  refresh: () => Promise<void>;
  run: (
    operation: Promise<Database>,
    message?: string,
    failure?: boolean,
  ) => Promise<boolean>;
  toast: (message: string, error?: boolean) => void;
  busy: boolean;
}
const Context = createContext<AppStore | null>(null);
export function StoreProvider({ children }: { children: ReactNode }) {
  const [db, setDb] = useState<Database>();
  const [error, setError] = useState("");
  const [busyCount, setBusyCount] = useState(0);
  const [notice, setNotice] = useState<{
    text: string;
    error: boolean;
    id: number;
  }>();
  const [userId, updateUserId] = useState<string | null>(() => {
    try {
      const value = sessionStorage.getItem(sessionKey);
      return value === "logged-out" ? null : (value ?? "admin");
    } catch {
      return "admin";
    }
  });
  const toast = (text: string, error = false) =>
    setNotice({ text, error, id: Date.now() });
  const refresh = async () => {
    try {
      setError("");
      setDb(await service.load());
    } catch {
      setError("数据加载失败，请重试。");
    }
  };
  useEffect(() => {
    void refresh();
    const changed = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) void refresh();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  useEffect(() => {
    if (notice) {
      const id = setTimeout(() => setNotice(undefined), 4200);
      return () => clearTimeout(id);
    }
  }, [notice]);
  const setUserId = (id: string | null) => {
    updateUserId(id);
    try {
      sessionStorage.setItem(sessionKey, id ?? "logged-out");
    } catch {
      /* Session still works in memory. */
    }
  };
  const run = async (
    operation: Promise<Database>,
    message?: string,
    failure = false,
  ) => {
    setBusyCount((count) => count + 1);
    try {
      setDb(await operation);
      if (message) toast(message, failure);
      return true;
    } catch (error) {
      toast(
        error instanceof Error ? error.message : "操作失败，请重试。",
        true,
      );
      return false;
    } finally {
      setBusyCount((count) => count - 1);
    }
  };
  if (!db)
    return (
      <div className="boot">
        <div className="spinner" />
        {error || "正在载入 Steward…"}
        {error && <button onClick={refresh}>重试</button>}
      </div>
    );
  return (
    <Context.Provider
      value={{
        db,
        userId,
        setUserId,
        refresh,
        run,
        toast,
        busy: busyCount > 0,
      }}
    >
      {children}
      {notice && (
        <div className={`toast ${notice.error ? "error" : ""}`} role="status">
          {notice.text}
          <button aria-label="关闭消息" onClick={() => setNotice(undefined)}>
            ×
          </button>
        </div>
      )}
    </Context.Provider>
  );
}
export function useStore() {
  const store = useContext(Context);
  if (!store) throw new Error("StoreProvider missing");
  return store;
}
export function useUser() {
  const { db, userId } = useStore();
  return db.users.find((user) => user.id === userId);
}
