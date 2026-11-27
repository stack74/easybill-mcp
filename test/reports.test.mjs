/**
 * easybill_revenue_by_customer against a mock easybill: paging, netting of
 * cancellations and credit notes, thresholds and the customer filters.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startMockApi, startServer } from "./helpers/mcp-client.mjs";

const snapshot = (id, name) => ({ id, display_name: name, company_name: name, number: `K${id}` });
const doc = (id, type, customer, net, gross, date, extra = {}) => ({
  id,
  type,
  customer_id: customer?.id ?? null,
  customer_snapshot: customer ?? null,
  amount_net: net,
  amount: gross,
  currency: "EUR",
  document_date: date,
  is_draft: false,
  ...extra,
});

const ALPHA = snapshot(1, "Alpha GmbH");
const BETA = snapshot(2, "Beta AG");
const GAMMA = snapshot(3, "Gamma KG");

// easybill stores cancellations and credit notes with negative amounts.
const DOCUMENTS = [
  doc(101, "INVOICE", ALPHA, 600000, 714000, "2026-02-01"),
  doc(102, "INVOICE", ALPHA, 100000, 119000, "2026-03-01"),
  doc(103, "STORNO", ALPHA, -100000, -119000, "2026-03-05"),
  doc(201, "INVOICE", BETA, 300000, 357000, "2026-04-01"),
  doc(202, "CREDIT", BETA, -50000, -59500, "2026-04-10"),
  doc(301, "INVOICE", GAMMA, 900000, 1071000, "2026-05-01"),
];

const CUSTOMERS = [
  { id: 1, display_name: "Alpha GmbH (current)", number: "K1", group_id: 7, additional_groups_ids: [], info_1: "SO" },
  { id: 2, display_name: "Beta AG", number: "K2", group_id: null, additional_groups_ids: [7], info_1: " so " },
  { id: 3, display_name: "Gamma KG", number: "K3", group_id: 9, additional_groups_ids: [], info_1: "RD" },
];

describe("easybill_revenue_by_customer", () => {
  let api;
  let server;
  const requests = [];

  before(async () => {
    api = await startMockApi((req, res) => {
      const url = new URL(req.url, "http://x");
      requests.push(url);
      const json = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/rest/v1/documents") {
        // Serve two pages to exercise paging (page size is ignored by the mock).
        const page = Number(url.searchParams.get("page"));
        const half = Math.ceil(DOCUMENTS.length / 2);
        const items = page === 1 ? DOCUMENTS.slice(0, half) : DOCUMENTS.slice(half);
        const types = (url.searchParams.get("type") ?? "").split(",");
        return json(200, {
          page,
          pages: 2,
          limit: 1000,
          total: DOCUMENTS.length,
          items: items.filter((d) => types.includes(d.type)),
        });
      }
      if (url.pathname === "/rest/v1/customers") {
        return json(200, { page: 1, pages: 1, limit: 1000, total: CUSTOMERS.length, items: CUSTOMERS });
      }
      json(404, { message: "not found" });
    });
    server = await startServer({ env: { EASYBILL_BASE_URL: api.baseUrl, EASYBILL_MAX_RETRIES: "0" } });
  });

  after(() => {
    server?.stop();
    api?.close();
  });

  const run = async (args) => {
    const { result } = await server.callTool("easybill_revenue_by_customer", {
      document_date: "2026-01-01,2026-12-31",
      ...args,
    });
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };

  it("nets cancellations and credit notes per customer, sorted by revenue", async () => {
    requests.length = 0;
    const out = await run({});
    const docRequest = requests.find((u) => u.pathname.endsWith("/documents"));
    assert.equal(docRequest.searchParams.get("type"), "INVOICE,STORNO,CREDIT,STORNO_CREDIT");
    assert.equal(docRequest.searchParams.get("is_draft"), "0");
    assert.equal(docRequest.searchParams.get("document_date"), "2026-01-01,2026-12-31");
    assert.equal(requests.filter((u) => u.pathname.endsWith("/documents")).length, 2, "reads every page");

    assert.deepEqual(
      out.rows.map((r) => [r.customer_id, r.net]),
      [
        [3, 900000],
        [1, 600000],
        [2, 250000],
      ],
    );
    const alpha = out.rows.find((r) => r.customer_id === 1);
    assert.equal(alpha.invoices, 2);
    assert.equal(alpha.cancellations, 1);
    assert.equal(alpha.gross, 714000);
    assert.equal(alpha.name, "Alpha GmbH");
    assert.deepEqual(out.totals, [{ currency: "EUR", net: 1750000, gross: 2082500, customers: 3 }]);
  });

  it("applies the minimum amount and can leave credit notes out", async () => {
    const out = await run({ min_amount: 500000 });
    assert.deepEqual(out.rows.map((r) => r.customer_id), [3, 1]);
    assert.equal(out.customers_total, 2);

    const gross = await run({ include_credit_notes: false });
    assert.equal(gross.rows.find((r) => r.customer_id === 2).net, 300000);
  });

  it("filters on current customer data: info_1 and main or additional group", async () => {
    const byInfo = await run({ info_1: "so" });
    assert.deepEqual(byInfo.rows.map((r) => r.customer_id), [1, 2]);
    assert.equal(byInfo.customer_filter.customers_matching, 2);
    assert.equal(byInfo.rows[0].name, "Alpha GmbH (current)", "uses the current customer name");

    const byGroup = await run({ customer_group_id: 7 });
    assert.deepEqual(byGroup.rows.map((r) => r.customer_id), [1, 2]);

    const { result } = await server.callTool("easybill_revenue_by_customer", {
      document_date: "2026-01-01,2026-12-31",
      info_1: "XY",
    });
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /No customers match/);
  });

  it("renders a markdown table and rejects a reversed period", async () => {
    const { result } = await server.callTool("easybill_revenue_by_customer", {
      document_date: "2026-01-01,2026-12-31",
      response_format: "markdown",
    });
    assert.match(result.content[0].text, /\| 1 \| Gamma KG \(id 3\) \| K3 \| 9,000\.00 EUR \|/);
    assert.match(result.content[0].text, /Total EUR: 17,500\.00 net/);

    const reversed = await server.callTool("easybill_revenue_by_customer", { document_date: "2026-12-31,2026-01-01" });
    assert.equal(reversed.result.isError, true);
  });
});
