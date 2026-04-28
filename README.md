# SupaMenu

Full-stack SupaMenu scaffold with:

- `mobile/`: Expo React Native app matching the provided mockups
- `backend/`: Express + TypeScript API with PostgreSQL auth/orders, checkout, invoice PDFs, and email receipts

## Mobile screens

- Splash
- Welcome / registration entry
- Login
- Restaurant search
- Nearby restaurants list
- Restaurant menu
- Checkout and payment selection
- Payment success
- Feedback rating

## Backend endpoints

- `POST /auth/register`
- `POST /auth/login`
- `GET /restaurants`
- `GET /restaurants/:restaurantId/menu`
- `POST /orders/checkout`
- `GET /orders/:orderId`
- `POST /feedback`
- `GET /health`
- `GET /dev/last-receipt-email`

## Backend auth and database

- Users must `register` first, then `login` separately to receive a JWT.
- Registration stores the user in PostgreSQL and requires `acceptedTerms: true`.
- Orders, order items, and feedback are persisted in PostgreSQL.
- After successful checkout, the backend generates an invoice PDF and emails it when SMTP is configured.

## Run the mobile app

```bash
cd mobile
npm install
npm start
```

## Run the backend

```bash
cd backend
npm install
npm run dev
```

The repo now includes `backend/.env` for local development.
Configure PostgreSQL in `backend/.env` using either `DATABASE_URL` or the `PG*` variables.
The backend auto-creates its tables on startup, and the SQL definition is also available in `backend/schema.sql`.

## Start PostgreSQL locally

If you do not already have a local Postgres instance with matching credentials, start one with Docker:

```bash
docker compose up -d
```

This starts Postgres on `localhost:5432` with:

- database: `supamenu`
- user: `postgres`
- password: `postgres`

## Notes

- Payment processing still uses a provider abstraction with `PAYMENT_MODE=mock` by default.
- SMTP settings enable real invoice emails after payment.
- If SMTP is not configured, the backend falls back to an Ethereal test inbox and exposes the latest preview at `GET /dev/last-receipt-email`.
- Checkout generates PDF invoices in `backend/storage/invoices`.
- The mobile app is currently UI-first and uses seeded local data; the next step is wiring it to these backend endpoints.
