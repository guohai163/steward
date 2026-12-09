import assert from "node:assert/strict";
import test from "node:test";
import { createServer as createHTTPServer } from "node:http";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

test("服务端趋势图按 API 返回的日期和指标绘制，个人审计保留 Key 链接筛选", async () => {
  const server = await createServer({
    configFile: false,
    server: {
      middlewareMode: true,
      hmr: { server: createHTTPServer() },
      watch: null,
    },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { UsageTrend } = await server.ssrLoadModule("/src/dashboard.tsx");
    const stats = Array.from({ length: 7 }, (_, i) => ({
      date: "2026-10-0" + (i + 1),
      count: i * 3,
      bytes: i * 2048,
      totalBytes: i * 4096,
    }));
    for (const [metric, title] of [
      ["count", "新增文件数"],
      ["bytes", "新增体积"],
      ["totalBytes", "容量"],
    ]) {
      const html = renderToStaticMarkup(
        createElement(UsageTrend, { stats, metric }),
      );
      assert.ok(html.includes("7 天" + title + "趋势"));
      assert.match(html, /2026-10-07/);
      assert.doesNotMatch(html, /NaN|Infinity/);
    }
    const { LiveAuditLog } = await server.ssrLoadModule(
      "/src/live/features-operations.tsx",
    );
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        {
          initialEntries: ["/live/audits?keyId=example-key-id&result=blocked"],
        },
        createElement(LiveAuditLog, { mine: true, revision: 0 }),
      ),
    );
    assert.match(html, /我的 Key 操作记录/);
    assert.match(html, /value="example-key-id"/);
    assert.match(html, /value="blocked" selected=""/);
    assert.match(html, /操作人、IP、请求 ID/);
  } finally {
    await server.close();
  }
});
