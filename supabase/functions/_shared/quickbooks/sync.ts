// Posting an organization's queued sales to QuickBooks (migration
// quickbooks_sync): a Sales Receipt per paid order, a Refund Receipt per
// package refund, and a void when an order stops being paid.
//
// Every receipt's private note carries the order's id, and before creating
// one the worker looks for a receipt with the same number and that id. So a
// run that posted but died before recording it adopts the receipt next time
// instead of posting a second; Intuit's requestid covers the same gap for an
// immediate retry.

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { intuitTidOf, logCall, QuickBooksClient, QuickBooksError, ReconnectNeeded, quoteQuery } from './client.ts';

const MAX_DOC_NUMBER = 21; // QuickBooks' limit on a transaction number
const MAX_ITEM_NAME = 100;

interface Connection {
  organization_id: string;
  realm_id: string;
  card_deposit_account_id: string;
  check_deposit_account_id: string;
  income_account_id: string;
}

interface SyncRow {
  id: number;
  organization_id: string;
  realm_id: string;
  kind: 'sale' | 'refund';
  order_id: string;
  package_purchase_id: string | null;
  txn_date: string;
  amount_cents: number;
  status: 'pending' | 'failed' | 'void_pending';
  version: number;
  request_id: string;
  qbo_txn_id: string | null;
}

interface SaleLine {
  source_type: 'service' | 'package' | 'event' | 'fee';
  source_id: string;
  item_name: string;
  description: string;
  service_date: string | null;
  quantity: number;
  amount_cents: number;
}

export interface SyncSummary {
  discovered: number;
  posted: number;
  voided: number;
  failed: number;
  error?: string;
}

const dollars = (cents: number) => Math.round(cents) / 100;

// Where a receipt's private note says which order it is, for adopting it.
const orderMarker = (orderId: string) => `ref ${orderId}`;

function clean(value: string | null | undefined) {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

// QuickBooks uses ':' for sub-items and sub-customers.
function qboName(value: string, max: number) {
  return clean(value.replace(/\s*:\s*/g, ' - ')).slice(0, max).trim();
}

class SyncProblem extends Error {}

// Runs one organization's sync: queue what's new, then post up to `limit`
// rows. Never throws; a problem reaching QuickBooks at all is the summary's
// error.
export async function syncOrganization(supabase: SupabaseClient, organizationId: string, limit = 25): Promise<SyncSummary> {
  const summary: SyncSummary = { discovered: 0, posted: 0, voided: 0, failed: 0 };

  // A failure the app finds itself, not in a call to Intuit (those are logged
  // where they're made), goes in the call log too, so the log has them all.
  const logProblem = (operation: string, message: string, extra: { realmId?: string | null; syncId?: number | null } = {}) =>
    logCall({ supabase, organizationId, ...extra }, { operation, succeeded: false, error_message: message });

  const { data: discovered, error: discoverError } = await supabase.rpc('quickbooks_discover', { p_organization_id: organizationId });
  if (discoverError) {
    await logProblem('sync discover', discoverError.message);
    return { ...summary, error: discoverError.message };
  }
  summary.discovered = discovered ?? 0;

  const { data: connection } = await supabase
    .from('quickbooks_connections')
    .select('organization_id, realm_id, card_deposit_account_id, check_deposit_account_id, income_account_id')
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (!connection) return summary;

  const { data: rows, error: claimError } = await supabase.rpc('quickbooks_claim', { p_organization_id: organizationId, p_limit: limit });
  if (claimError) {
    await logProblem('sync claim', claimError.message, { realmId: connection.realm_id });
    return { ...summary, error: claimError.message };
  }
  if (!rows?.length) {
    await supabase.from('quickbooks_connections').update({ last_sync_at: new Date().toISOString() }).eq('organization_id', organizationId);
    return summary;
  }

  let client: QuickBooksClient;
  try {
    client = await QuickBooksClient.forOrganization(supabase, organizationId);
  } catch (e) {
    await releaseClaims(supabase, rows as SyncRow[]);
    if (!intuitTidOf(e)) await logProblem('sync connect', (e as Error).message, { realmId: connection.realm_id });
    return { ...summary, error: (e as Error).message };
  }
  const worker = new ReceiptPoster(supabase, client, connection as Connection);

  for (const row of rows as SyncRow[]) {
    client.syncId = row.id;
    client.lastIntuitTid = null;
    try {
      if (row.status === 'void_pending') {
        await worker.voidSale(row);
        summary.voided++;
      } else if (row.kind === 'sale') {
        await worker.postSale(row);
        summary.posted++;
      } else {
        await worker.postRefund(row);
        summary.posted++;
      }
    } catch (e) {
      summary.failed++;
      const message = e instanceof Error ? e.message : String(e);
      const operation = `sync ${row.status === 'void_pending' ? 'void' : row.kind}`;
      if (!(e instanceof QuickBooksError)) await logProblem(operation, message, { realmId: row.realm_id, syncId: row.id });
      await finish(supabase, row, {
        status: row.status === 'void_pending' ? 'void_pending' : 'failed',
        error: message,
        intuitTid: intuitTidOf(e),
      });
      // Nothing else will work until it's reconnected.
      if (e instanceof ReconnectNeeded) {
        await releaseClaims(supabase, (rows as SyncRow[]).filter((r) => r.id !== row.id));
        summary.error = message;
        break;
      }
    }
  }

  await supabase.from('quickbooks_connections').update({ last_sync_at: new Date().toISOString() }).eq('organization_id', organizationId);
  return summary;
}

async function releaseClaims(supabase: SupabaseClient, rows: SyncRow[]) {
  if (!rows.length) return;
  await supabase.from('quickbooks_sync').update({ claimed_until: null }).in('id', rows.map((r) => r.id));
}

async function finish(
  supabase: SupabaseClient,
  row: SyncRow,
  outcome: {
    status: string;
    txnId?: string | null;
    docNumber?: string | null;
    customerId?: string | null;
    error?: string | null;
    intuitTid?: string | null;
  },
) {
  const { error } = await supabase.rpc('quickbooks_finish', {
    p_id: row.id,
    p_version: row.version,
    p_status: outcome.status,
    p_qbo_txn_id: outcome.txnId ?? null,
    p_qbo_doc_number: outcome.docNumber ?? null,
    p_qbo_customer_id: outcome.customerId ?? null,
    p_error: outcome.error ?? null,
    p_intuit_tid: outcome.intuitTid ?? null,
  });
  if (error) console.error(`quickbooks_finish ${row.id} failed:`, error.message);
}

class ReceiptPoster {
  private paymentMethods: Map<string, string> | null = null;

  constructor(
    private readonly supabase: SupabaseClient,
    private readonly client: QuickBooksClient,
    private readonly connection: Connection,
  ) {}

  // Records a row's success, with the intuit_tid of the call that did it.
  private done(row: SyncRow, outcome: { status: string; txnId?: string | null; docNumber?: string | null; customerId?: string | null }) {
    return finish(this.supabase, row, { ...outcome, intuitTid: this.client.lastIntuitTid });
  }

  // ── Sales ──────────────────────────────────

  async postSale(row: SyncRow) {
    const order = await this.order(row.order_id);
    if (order.total_cents !== row.amount_cents) {
      throw new SyncProblem(`The order's total changed to $${dollars(order.total_cents).toFixed(2)} after it was queued.`);
    }

    const { data: lines, error } = await this.supabase.rpc('quickbooks_sale_lines', { p_order_id: row.order_id });
    if (error) throw new Error(error.message);
    const saleLines = (lines ?? []) as SaleLine[];
    const linesTotal = saleLines.reduce((sum, line) => sum + line.amount_cents, 0);
    if (!saleLines.length || linesTotal !== order.total_cents) {
      throw new SyncProblem(
        `The order's lines add up to $${dollars(linesTotal).toFixed(2)}, not its total of $${dollars(order.total_cents).toFixed(2)}.`,
      );
    }

    const payment = await this.payment(order);
    const docNumber = String(order.order_number).slice(0, MAX_DOC_NUMBER);

    const existing = await this.findOwn('SalesReceipt', docNumber, row.order_id);
    if (existing) {
      await this.done(row, {
        status: 'synced',
        txnId: existing.Id,
        docNumber: existing.DocNumber ?? docNumber,
        customerId: existing.CustomerRef?.value ?? null,
      });
      return;
    }

    const customerId = await this.customer(order);
    const qboLines = [];
    for (const line of saleLines) {
      qboLines.push(this.line(line, await this.item(line.source_type, line.source_id, line.item_name)));
    }

    const email = clean(order.billing_email || order.customers?.email);
    const created = await this.client.request('POST', 'salesreceipt', {
      params: { requestid: row.request_id },
      body: {
        DocNumber: docNumber,
        TxnDate: row.txn_date,
        CustomerRef: { value: customerId },
        DepositToAccountRef: { value: payment.depositAccountId },
        ...(payment.methodId ? { PaymentMethodRef: { value: payment.methodId } } : {}),
        ...(payment.reference ? { PaymentRefNum: payment.reference.slice(0, MAX_DOC_NUMBER) } : {}),
        ...(email ? { BillEmail: { Address: email } } : {}),
        PrivateNote: [`Order ${order.order_number}`, payment.note, orderMarker(row.order_id)].filter(Boolean).join(' · '),
        Line: qboLines,
      },
    });
    const receipt = created.SalesReceipt;
    await this.done(row, { status: 'synced', txnId: receipt.Id, docNumber: receipt.DocNumber ?? docNumber, customerId });
  }

  async voidSale(row: SyncRow) {
    let txnId = row.qbo_txn_id;
    if (!txnId) {
      const { data: order } = await this.supabase.from('orders').select('order_number').eq('id', row.order_id).single();
      txnId = (await this.findOwn('SalesReceipt', String(order?.order_number ?? ''), row.order_id))?.Id ?? null;
    }
    if (txnId) {
      const current = (await this.client.request('GET', `salesreceipt/${txnId}`)).SalesReceipt;
      // QuickBooks zeroes a voided receipt and starts its note "Voided".
      const alreadyVoid = Number(current.TotalAmt) === 0 && String(current.PrivateNote ?? '').startsWith('Voided');
      if (!alreadyVoid) {
        // A sales receipt is voided by a sparse update with include=void;
        // operation=void would try to void a card charge on it instead.
        await this.client.request('POST', 'salesreceipt', {
          params: { include: 'void' },
          body: { Id: current.Id, SyncToken: current.SyncToken, sparse: true },
        });
      }
    }
    await this.done(row, { status: 'voided', txnId });
  }

  // ── Refunds ────────────────────────────────

  async postRefund(row: SyncRow) {
    const order = await this.order(row.order_id);
    const { data: sale } = await this.supabase
      .from('quickbooks_sync')
      .select('qbo_customer_id')
      .eq('order_id', row.order_id)
      .eq('kind', 'sale')
      .single();
    const { data: purchase, error } = await this.supabase
      .from('package_purchases')
      .select('package_id, package_name, refund_note')
      .eq('id', row.package_purchase_id!)
      .single();
    if (error) throw new Error(error.message);

    const docNumber = `${order.order_number}-R`.slice(0, MAX_DOC_NUMBER);
    const existing = await this.findOwn('RefundReceipt', docNumber, row.order_id);
    if (existing) {
      await this.done(row, { status: 'synced', txnId: existing.Id, docNumber: existing.DocNumber ?? docNumber });
      return;
    }

    const payment = await this.payment(order);
    const customerId = sale?.qbo_customer_id ?? (await this.customer(order));
    const item = await this.item('package', purchase.package_id, purchase.package_name);
    const created = await this.client.request('POST', 'refundreceipt', {
      params: { requestid: row.request_id },
      body: {
        DocNumber: docNumber,
        TxnDate: row.txn_date,
        CustomerRef: { value: customerId },
        DepositToAccountRef: { value: payment.depositAccountId },
        ...(payment.methodId ? { PaymentMethodRef: { value: payment.methodId } } : {}),
        PrivateNote: [`Refund of order ${order.order_number}`, clean(purchase.refund_note), orderMarker(row.order_id)]
          .filter(Boolean)
          .join(' · '),
        Line: [
          {
            DetailType: 'SalesItemLineDetail',
            Amount: dollars(row.amount_cents),
            Description: `Refund: ${purchase.package_name}`,
            SalesItemLineDetail: { ItemRef: { value: item }, Qty: 1, UnitPrice: dollars(row.amount_cents) },
          },
        ],
      },
    });
    const receipt = created.RefundReceipt;
    await this.done(row, { status: 'synced', txnId: receipt.Id, docNumber: receipt.DocNumber ?? docNumber, customerId });
  }

  // ── Pieces ─────────────────────────────────

  private async order(orderId: string) {
    const { data, error } = await this.supabase
      .from('orders')
      .select(
        'id, order_number, total_cents, payment_provider, payment_transaction_id, ' +
          'billing_first_name, billing_last_name, billing_company, billing_email, billing_phone, ' +
          'billing_address_line1, billing_address_line2, billing_city, billing_state, billing_postal_code, billing_country, ' +
          'customers(name, email, phone), check_payments(check_number, amount_cents)',
      )
      .eq('id', orderId)
      .single();
    if (error) throw new Error(error.message);
    const order = data as any;
    order.check_payments = Array.isArray(order.check_payments) ? order.check_payments[0] ?? null : order.check_payments;
    return order;
  }

  // Which account the money went to, how it was paid, and its reference.
  private async payment(order: any) {
    if (order.payment_provider === 'check') {
      const check = order.check_payments;
      if (!check) throw new SyncProblem('No check payment is recorded on this order.');
      if (check.amount_cents !== order.total_cents) {
        throw new SyncProblem(
          `The check was for $${dollars(check.amount_cents).toFixed(2)} but the order is $${dollars(order.total_cents).toFixed(2)}. ` +
            'Correct the check payment on the order, or enter this sale in QuickBooks by hand.',
        );
      }
      return {
        depositAccountId: this.connection.check_deposit_account_id,
        methodId: await this.paymentMethod(['check']),
        reference: clean(check.check_number) || null,
        note: check.check_number ? `Check ${clean(check.check_number)}` : 'Check',
      };
    }
    if (order.payment_provider === 'authnet' || order.payment_provider === 'stripe') {
      const { data: attempt } = await this.supabase
        .from('payment_attempts')
        .select('card_brand, card_last4')
        .eq('order_id', order.id)
        .eq('status', 'approved')
        .limit(1)
        .maybeSingle();
      const brand = clean(attempt?.card_brand).toLowerCase();
      const names = [
        ...(brand === 'amex' || brand.includes('american') ? ['american express'] : []),
        ...(brand.includes('master') ? ['mastercard', 'master card'] : []),
        ...(brand ? [brand] : []),
        'credit card',
      ];
      const processor = order.payment_provider === 'stripe' ? 'Stripe' : 'Authorize.net';
      return {
        depositAccountId: this.connection.card_deposit_account_id,
        methodId: await this.paymentMethod(names),
        reference: clean(order.payment_transaction_id) || null,
        note: [processor, clean(order.payment_transaction_id), attempt?.card_last4 ? `card ending ${attempt.card_last4}` : '']
          .filter(Boolean)
          .join(' '),
      };
    }
    throw new SyncProblem(`This order's payment (${order.payment_provider ?? 'none recorded'}) can't be sent to QuickBooks.`);
  }

  // The company's payment method matching the first of `names` it has, if any.
  private async paymentMethod(names: string[]) {
    if (!this.paymentMethods) {
      const methods = await this.client.query('PaymentMethod', 'select * from PaymentMethod maxresults 1000');
      this.paymentMethods = new Map(methods.map((m: any) => [clean(m.Name).toLowerCase(), String(m.Id)]));
    }
    for (const name of names) {
      const id = this.paymentMethods.get(name);
      if (id) return id;
    }
    return null;
  }

  private line(line: SaleLine, itemId: string) {
    // QuickBooks wants Amount = Qty × UnitPrice; a total that doesn't divide
    // evenly goes as one line for the whole amount.
    const even = line.quantity > 0 && line.amount_cents % line.quantity === 0;
    return {
      DetailType: 'SalesItemLineDetail',
      Amount: dollars(line.amount_cents),
      Description: clean(line.description).slice(0, 4000),
      SalesItemLineDetail: {
        ItemRef: { value: itemId },
        Qty: even ? line.quantity : 1,
        UnitPrice: dollars(even ? line.amount_cents / line.quantity : line.amount_cents),
        ...(line.service_date ? { ServiceDate: line.service_date } : {}),
      },
    };
  }

  // A receipt of ours with this number, from a run that posted it but never
  // recorded that it had.
  private async findOwn(entity: 'SalesReceipt' | 'RefundReceipt', docNumber: string, orderId: string) {
    if (!docNumber) return null;
    const found = await this.client.query(entity, `select * from ${entity} where DocNumber = ${quoteQuery(docNumber)}`);
    // A voided one (an order paid, undone and paid again) doesn't count.
    return (
      found.find((txn: any) => {
        const note = String(txn.PrivateNote ?? '');
        return note.includes(orderMarker(orderId)) && !note.startsWith('Voided');
      }) ?? null
    );
  }

  // The QuickBooks item a service, package, event or fee rule posts as: remembered,
  // else an item with its name, else a new service item.
  private async item(sourceType: string, sourceId: string, name: string) {
    const key = { organization_id: this.connection.organization_id, realm_id: this.connection.realm_id, source_type: sourceType, source_id: sourceId };
    const { data: known } = await this.supabase.from('quickbooks_items').select('qbo_item_id').match(key).maybeSingle();
    if (known) return known.qbo_item_id as string;

    const itemName = qboName(name, MAX_ITEM_NAME) || `${sourceType} ${sourceId.slice(0, 8)}`;
    let item = (await this.client.query('Item', `select * from Item where Name = ${quoteQuery(itemName)}`))[0];
    if (!item) {
      try {
        item = (
          await this.client.request('POST', 'item', {
            body: { Name: itemName, Type: 'Service', IncomeAccountRef: { value: this.connection.income_account_id } },
          })
        ).Item;
      } catch (e) {
        if (e instanceof QuickBooksError && e.code === '6240') {
          throw new SyncProblem(
            `QuickBooks already has an inactive product or service named "${itemName}". Make it active again, or rename it, and retry.`,
          );
        }
        throw e;
      }
    }
    await this.supabase.from('quickbooks_items').upsert({ ...key, qbo_item_id: String(item.Id), qbo_item_name: item.Name ?? itemName });
    return String(item.Id);
  }

  // The QuickBooks customer for an order's buyer: remembered, else one with
  // their name and the same email, else a new one. Someone else with the
  // same name gets "Name (email)", since QuickBooks names must be unique.
  private async customer(order: any) {
    const billingName = clean(`${order.billing_first_name ?? ''} ${order.billing_last_name ?? ''}`);
    const email = clean(order.billing_email || order.customers?.email).toLowerCase();
    const name = qboName(billingName || order.customers?.name || email || `Order ${order.order_number}`, 400);
    const key = {
      organization_id: this.connection.organization_id,
      realm_id: this.connection.realm_id,
      email_key: email,
      name_key: name.toLowerCase(),
    };
    const { data: known } = await this.supabase.from('quickbooks_customers').select('qbo_customer_id').match(key).maybeSingle();
    if (known) return known.qbo_customer_id as string;

    const candidates = email ? [name, qboName(`${name} (${email})`, 500)] : [name];
    for (const displayName of candidates) {
      const [found] = await this.client.query('Customer', `select * from Customer where DisplayName = ${quoteQuery(displayName)}`);
      if (found) {
        const foundEmail = clean(found.PrimaryEmailAddr?.Address).toLowerCase();
        if (foundEmail !== email) continue; // somebody else with this name
        return await this.rememberCustomer(key, found);
      }
      try {
        const created = await this.client.request('POST', 'customer', { body: this.customerBody(order, displayName, email) });
        return await this.rememberCustomer(key, created.Customer);
      } catch (e) {
        // An inactive customer has the name; try the next one.
        if (e instanceof QuickBooksError && e.code === '6240') continue;
        throw e;
      }
    }
    throw new SyncProblem(`QuickBooks already has other customers named "${candidates.join('" and "')}".`);
  }

  private async rememberCustomer(key: Record<string, string>, customer: any) {
    await this.supabase
      .from('quickbooks_customers')
      .upsert({ ...key, qbo_customer_id: String(customer.Id), qbo_display_name: customer.DisplayName ?? null });
    return String(customer.Id);
  }

  private customerBody(order: any, displayName: string, email: string) {
    const phone = clean(order.billing_phone || order.customers?.phone);
    const line1 = clean(order.billing_address_line1);
    return {
      DisplayName: displayName,
      ...(clean(order.billing_first_name) ? { GivenName: clean(order.billing_first_name).slice(0, 100) } : {}),
      ...(clean(order.billing_last_name) ? { FamilyName: clean(order.billing_last_name).slice(0, 100) } : {}),
      ...(clean(order.billing_company) ? { CompanyName: clean(order.billing_company).slice(0, 100) } : {}),
      ...(email ? { PrimaryEmailAddr: { Address: email } } : {}),
      ...(phone ? { PrimaryPhone: { FreeFormNumber: phone.slice(0, 30) } } : {}),
      ...(line1
        ? {
            BillAddr: {
              Line1: line1,
              ...(clean(order.billing_address_line2) ? { Line2: clean(order.billing_address_line2) } : {}),
              City: clean(order.billing_city),
              CountrySubDivisionCode: clean(order.billing_state),
              PostalCode: clean(order.billing_postal_code),
              Country: clean(order.billing_country),
            },
          }
        : {}),
    };
  }
}
