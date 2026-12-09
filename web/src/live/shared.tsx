import type { ReactNode } from "react";
import { Empty, Notice } from "../components";
export function Table({
  headers,
  children,
  empty,
  loading,
  error,
}: {
  headers: string[];
  children: ReactNode;
  empty?: string;
  loading?: boolean;
  error?: string;
}) {
  return (
    <section className="panel">
      {error ? (
        <Notice warning>{error}</Notice>
      ) : loading ? (
        <p className="panel-body" role="status">
          正在加载…
        </p>
      ) : empty ? (
        <Empty title={empty} description="" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {headers.map((label) => (
                  <th key={label}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>{children}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
export function Feedback({
  error,
  message,
}: {
  error?: string;
  message?: string;
}) {
  return error ? (
    <p className="inline-error" role="alert">
      {error}
    </p>
  ) : message ? (
    <p className="live-note" role="status">
      {message}
    </p>
  ) : null;
}
