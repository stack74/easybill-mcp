/**
 * Reports computed on the server: the documents are paged in bulk and summed
 * here, so the agent gets one compact table instead of hundreds of documents
 * (and cannot get the arithmetic wrong).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CHARACTER_LIMIT } from "../constants.js";
import { responseFormatSchema } from "../schemas/common.js";
import type { ApiClient } from "../services/client.js";
import { type EasybillList, type Record_, type ResponseFormat, type ToolResult, textResult } from "../services/format.js";
import { type Args, registerRead } from "./registry.js";

/** Largest page easybill serves. */
const PAGE_SIZE = 1000;
/** Upper bound on pages fetched per report, so one call cannot run for many minutes. */
const MAX_DOCUMENT_PAGES = 30;
const MAX_CUSTOMER_PAGES = 30;

/**
 * Document types that count as revenue, and in which direction. Cancellations
 * and credit notes carry negative amounts in easybill, but the sign is forced
 * here so the result does not depend on that.
 */
const REVENUE_SIGN: Record<string, 1 | -1> = {
  INVOICE: 1,
  STORNO: -1,
  CREDIT: -1,
  STORNO_CREDIT: 1,
};

const DATE_RANGE = /^\d{4}-\d{2}-\d{2},\d{4}-\d{2}-\d{2}$/;

interface Row {
  customer_id: number | null;
  customer_number: string | null;
  name: string;
  currency: string;
  net: number;
  gross: number;
  invoices: number;
  cancellations: number;
  credit_notes: number;
  first_document_date: string | null;
  last_document_date: string | null;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

function customerName(customer: Record_ | undefined): string | null {
  if (!customer) return null;
  return (
    str(customer.display_name) ??
    str(customer.company_name) ??
    (str([customer.first_name, customer.last_name].filter((p) => typeof p === "string").join(" ")) || null)
  );
}

/** 123456 -> "1,234.56" */
function money(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}

/** Pages a list endpoint completely, or reports that it is too large. */
async function fetchAll(
  client: ApiClient,
  path: string,
  query: Record<string, string | number>,
  maxPages: number,
): Promise<{ items: Record_[]; total: number } | { tooLarge: number }> {
  const items: Record_[] = [];
  let total = 0;
  for (let page = 1; ; page++) {
    const list = await client.request<EasybillList<Record_>>(path, { query: { ...query, limit: PAGE_SIZE, page } });
    const pageItems = Array.isArray(list?.items) ? list.items : [];
    items.push(...pageItems);
    total = list?.total ?? items.length;
    const pages = list?.pages ?? 1;
    if (page === 1 && pages > maxPages) return { tooLarge: total };
    if (page >= pages || pageItems.length === 0) break;
  }
  return { items, total };
}

/** Lower-cased, trimmed, for matching free-text customer fields. */
const norm = (value: unknown): string => (typeof value === "string" ? value.trim().toLowerCase() : "");

export function registerReportTools(server: McpServer, client: ApiClient): void {
  registerRead(
    server,
    {
      name: "easybill_revenue_by_customer",
      title: "Revenue by customer",
      description:
        "Revenue per customer for a period, computed on the server: net and gross totals and the number of " +
        "documents per customer, sorted by net revenue. Use this for 'which customers ordered more than X in " +
        "2026', top customers, or a customer ranking — not easybill_list_documents.\n\n" +
        "What counts: completed (non-draft) invoices, minus cancellations (STORNO) and, by default, credit " +
        "notes (CREDIT; a cancelled credit note counts back in). Each document counts in the period of its own " +
        "document_date, so an invoice from December cancelled in January lowers January. Offers, orders, " +
        "delivery notes, proforma invoices and drafts are ignored.\n\n" +
        "Optionally restrict to customers by their CURRENT data (not the copy stored on old documents): " +
        "customer group (main or additional group) or the free-text fields info_1 / info_2. Use these when " +
        "the account records something like the responsible sales person there.\n\n" +
        "Amounts are integers in CENTS. Returns: { period, totals[], customers_total, rows[] }.",
      inputSchema: {
        document_date: z
          .string()
          .regex(DATE_RANGE, "use 'YYYY-MM-DD,YYYY-MM-DD'")
          .describe("Period as an inclusive range 'YYYY-MM-DD,YYYY-MM-DD' (document date, Europe/Berlin), e.g. '2026-01-01,2026-12-31'."),
        min_amount: z
          .number()
          .int()
          .optional()
          .describe("Only customers whose NET revenue in the period is at least this many CENTS (500000 = 5,000.00 EUR)."),
        include_credit_notes: z
          .boolean()
          .default(true)
          .describe("Subtract credit notes (CREDIT). Default true. Cancellations are always subtracted."),
        customer_group_id: z
          .union([z.number().int(), z.array(z.number().int()).min(1)])
          .optional()
          .describe("Only customers in this customer group (or one of these), as main or additional group. IDs from easybill_list_customer_groups."),
        info_1: z
          .string()
          .min(1)
          .optional()
          .describe("Only customers whose 'info_1' field equals this value (case-insensitive, surrounding spaces ignored)."),
        info_2: z
          .string()
          .min(1)
          .optional()
          .describe("Only customers whose 'info_2' field equals this value (case-insensitive, surrounding spaces ignored)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(50)
          .describe("Customers to list, highest revenue first (default 50). Totals always cover all matching customers."),
        response_format: responseFormatSchema,
      },
    },
    async (args: Args): Promise<ToolResult> => {
      const period = args.document_date as string;
      const [from, to] = period.split(",") as [string, string];
      if (from > to) return textResult(`Error: the period starts after it ends (${period}).`, true);

      const includeCredits = args.include_credit_notes !== false;
      const groupIds =
        args.customer_group_id === undefined
          ? undefined
          : new Set((Array.isArray(args.customer_group_id) ? args.customer_group_id : [args.customer_group_id]) as number[]);
      const info1 = args.info_1 === undefined ? undefined : norm(args.info_1);
      const info2 = args.info_2 === undefined ? undefined : norm(args.info_2);
      const filtered = groupIds !== undefined || info1 !== undefined || info2 !== undefined;

      // Customer filter: decided on current customer data, so a field filled in today
      // also applies to last year's documents.
      let customers: Map<number, Record_> | undefined;
      if (filtered) {
        const result = await fetchAll(client, "/customers", {}, MAX_CUSTOMER_PAGES);
        if ("tooLarge" in result) {
          return textResult(
            `Error: the account has ${result.tooLarge} customers — too many to filter here. ` +
              "Run the report without a customer filter.",
            true,
          );
        }
        customers = new Map();
        for (const customer of result.items) {
          const groups = [customer.group_id, ...(Array.isArray(customer.additional_groups_ids) ? customer.additional_groups_ids : [])];
          if (groupIds && !groups.some((g) => typeof g === "number" && groupIds.has(g))) continue;
          if (info1 !== undefined && norm(customer.info_1) !== info1) continue;
          if (info2 !== undefined && norm(customer.info_2) !== info2) continue;
          if (typeof customer.id === "number") customers.set(customer.id, customer);
        }
        if (customers.size === 0) {
          return textResult(
            "No customers match the customer filter " +
              `(${[
                groupIds ? `customer_group_id=${[...groupIds].join(",")}` : "",
                info1 !== undefined ? `info_1='${String(args.info_1)}'` : "",
                info2 !== undefined ? `info_2='${String(args.info_2)}'` : "",
              ]
                .filter(Boolean)
                .join(", ")}). Check the value with easybill_get_customer on a customer that should match.`,
          );
        }
      }

      const types = Object.keys(REVENUE_SIGN).filter((t) => includeCredits || (t !== "CREDIT" && t !== "STORNO_CREDIT"));
      const docs = await fetchAll(
        client,
        "/documents",
        { type: types.join(","), is_draft: 0, document_date: period },
        MAX_DOCUMENT_PAGES,
      );
      if ("tooLarge" in docs) {
        return textResult(
          `Error: ${docs.tooLarge} documents in ${period} — more than this report reads in one call ` +
            `(${MAX_DOCUMENT_PAGES * PAGE_SIZE}). Split the period, e.g. by quarter, and add the results up.`,
          true,
        );
      }

      const rows = new Map<string, Row>();
      let documentsCounted = 0;
      for (const doc of docs.items) {
        const sign = REVENUE_SIGN[String(doc.type)];
        if (!sign || doc.is_draft === true) continue;
        const customerId = typeof doc.customer_id === "number" ? doc.customer_id : null;
        if (customers && (customerId === null || !customers.has(customerId))) continue;

        const current = customerId === null ? undefined : customers?.get(customerId);
        const snapshot = (doc.customer_snapshot ?? undefined) as Record_ | undefined;
        const currency = str(doc.currency) ?? "EUR";
        const key = `${customerId ?? "none"}|${currency}`;
        let row = rows.get(key);
        if (!row) {
          row = {
            customer_id: customerId,
            customer_number: str(current?.number) ?? str(snapshot?.number),
            name: customerName(current) ?? customerName(snapshot) ?? (customerId === null ? "(no customer)" : `customer ${customerId}`),
            currency,
            net: 0,
            gross: 0,
            invoices: 0,
            cancellations: 0,
            credit_notes: 0,
            first_document_date: null,
            last_document_date: null,
          };
          rows.set(key, row);
        }

        const signed = (value: unknown): number => (doc.type === "INVOICE" ? num(value) : sign * Math.abs(num(value)));
        row.net += signed(doc.amount_net);
        row.gross += signed(doc.amount);
        if (doc.type === "INVOICE") row.invoices++;
        else if (doc.type === "STORNO") row.cancellations++;
        else row.credit_notes++;
        const date = str(doc.document_date);
        if (date) {
          if (!row.first_document_date || date < row.first_document_date) row.first_document_date = date;
          if (!row.last_document_date || date > row.last_document_date) row.last_document_date = date;
        }
        documentsCounted++;
      }

      const minAmount = args.min_amount as number | undefined;
      const all = [...rows.values()]
        .filter((r) => minAmount === undefined || r.net >= minAmount)
        .sort((a, b) => b.net - a.net || a.name.localeCompare(b.name));

      const totalsByCurrency = new Map<string, { currency: string; net: number; gross: number; customers: number }>();
      for (const r of all) {
        const t = totalsByCurrency.get(r.currency) ?? { currency: r.currency, net: 0, gross: 0, customers: 0 };
        t.net += r.net;
        t.gross += r.gross;
        t.customers++;
        totalsByCurrency.set(r.currency, t);
      }
      const totals = [...totalsByCurrency.values()];

      const limit = args.limit as number;
      const output: Record_ = {
        period: { from, to },
        basis: "net revenue = invoices - cancellations" + (includeCredits ? " - credit notes" : "") + ", completed documents only",
        ...(filtered
          ? {
              customer_filter: {
                ...(groupIds ? { customer_group_id: [...groupIds] } : {}),
                ...(info1 !== undefined ? { info_1: args.info_1 } : {}),
                ...(info2 !== undefined ? { info_2: args.info_2 } : {}),
                customers_matching: customers?.size ?? 0,
              },
            }
          : {}),
        ...(minAmount !== undefined ? { min_amount: minAmount } : {}),
        documents_counted: documentsCounted,
        customers_total: all.length,
        totals,
        rows: all.slice(0, limit),
        ...(all.length > limit ? { rows_truncated: true, rows_hint: `Showing ${limit} of ${all.length}; raise 'limit' for more.` } : {}),
      };

      const format = (args.response_format as ResponseFormat | undefined) ?? "markdown";
      let text: string;
      if (format === "json") {
        text = JSON.stringify(output, null, 2);
      } else if (all.length === 0) {
        text =
          `No revenue found for ${from} to ${to}` +
          (minAmount !== undefined ? ` with at least ${money(minAmount)} net per customer` : "") +
          (filtered ? " for the filtered customers" : "") +
          ".";
      } else {
        const shown = all.slice(0, limit);
        const lines = [
          `# Revenue by customer, ${from} to ${to}`,
          `${String(output.basis)}. Amounts net unless marked.`,
          "",
          ...totals.map(
            (t) => `**Total ${t.currency}: ${money(t.net)} net / ${money(t.gross)} gross** across ${t.customers} customers`,
          ),
          ...(filtered ? [`Customer filter matched ${customers?.size ?? 0} customers.`] : []),
          "",
          "| # | Customer | No. | Net | Gross | Invoices | Cancelled | Credit notes |",
          "|---|---|---|---:|---:|---:|---:|---:|",
          ...shown.map(
            (r, i) =>
              `| ${i + 1} | ${r.name.replace(/\|/g, "/")}${r.customer_id === null ? "" : ` (id ${r.customer_id})`} | ` +
              `${r.customer_number ?? ""} | ${money(r.net)} ${r.currency} | ${money(r.gross)} | ${r.invoices} | ` +
              `${r.cancellations} | ${r.credit_notes} |`,
          ),
        ];
        if (all.length > limit) lines.push("", `Showing ${limit} of ${all.length} customers; raise 'limit' for more.`);
        text = lines.join("\n");
        if (text.length > CHARACTER_LIMIT) {
          text = `${text.slice(0, CHARACTER_LIMIT)}\n\n(truncated — lower 'limit' or use response_format 'json')`;
        }
      }

      return { content: [{ type: "text", text }], structuredContent: output };
    },
  );
}
