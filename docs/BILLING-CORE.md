# Billing core

How money, invoices and services stay in step. Read this before changing anything that touches a payment.

## Rules

1. **One way to pay.** Only `modules/billing/settlement.service.ts` changes whether an invoice is paid. Gateway callbacks, manual payments, account credit and "mark as paid" all go through it.
2. **Every movement is in the ledger.** `LedgerEntry` rows are balanced, in whole paisa/cents, and never changed or deleted. A correction is a new entry.
3. **Money is never refused after the gateway took it.** What an invoice does not need (paid twice, wrong currency, invoice cancelled) becomes account credit and staff get an alert.
4. **Follow-up work is an event.** Setup, renewal, unsuspend, emails and affiliate commission run from `DomainEvent` rows saved in the same transaction as the payment. A failed handler is repeated (1 min to 6 h, 10 times), then staff are alerted. Handlers check the current state first and can run twice.
5. **The server comes first.** A service becomes `SUSPENDED`, `ACTIVE` or `TERMINATED` only after WHM or Virtualizor confirmed it.
6. **Issued invoices are kept.** "Delete" cancels and hides an invoice.

## Behaviour worth knowing

| Situation | Result |
|---|---|
| Renewal invoice cancelled | That period is not billed; billing goes on with the next one. |
| Auto-renew off | No renewal invoice. The service is suspended after the paid period plus the grace days. |
| Service suspended by staff | A payment does not lift it, and it is not terminated automatically. |
| Several overdue invoices | The service comes back when none of them is past the grace days. |
| Order cancelled | Open invoice and pending services are cancelled, stock is given back. Running services and paid money are left to staff, with an alert. |
| Service terminated | Its open invoices are cancelled. An invoice shared with running services is reported to staff. |
| cPanel setup fails | Repeated 5 times. The order stays in processing. Domain registration is not repeated automatically, because it costs money. |

## Processes

`npm start` runs the API and, unless `RUN_JOBS_IN_API=false`, the background jobs. `npm run start:worker` runs only the background jobs. Both use the same environment. Jobs are locked in MongoDB, so several workers are safe.

## Daily check

The `reconciliation` task compares invoices, ledger, account credit and services. Findings are listed at `GET /billing/reconciliation` and close themselves once fixed. Failed events are at `GET /billing/events?status=DEAD`; `POST /billing/events/:id/retry` runs one again.

## Tests

```
npm test                    # no database
MONGODB_URI_TEST="mongodb://127.0.0.1:27017/?replicaSet=rs0" npm run test:integration
```
