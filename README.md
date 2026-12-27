# POS Inventory System - Backend

This is the backend for the POS Inventory System. It provides APIs for managing inventory, sales, and other related functionalities.

## Database Setup

The system uses PostgreSQL as its database. Before running the application, you need to set up the database tables.

### Prerequisites

- Node.js (v14 or higher)
- PostgreSQL (v12 or higher)
- npm or yarn

### Installation

1. Clone the repository (if you haven't already)
2. Navigate to the backend directory:
   ```
   cd backend
   ```
3. Install dependencies:
   ```
   npm install
   ```
   or
   ```
   yarn install
   ```

### Database Configuration

Create an empty PostgreSQL database and set `DATABASE_URL` in `.env` (see `.env.example`). The server creates and updates its own tables when it starts; `npm run migrate` does the same without starting it.

## Running the Application

After setting up the database, you can start the backend server with:

```
npm start
```
or
```
yarn start
```

The server will start and listen for requests on the configured port.
## Schema changes (migrations)

`src/init_db.ts` is the frozen **baseline**. Do not add schema changes to it.
Every change goes in a new file `src/migrations/NNNN_short_name.ts` exporting
`up(client)`. It runs once per database, in name order, in its own transaction,
and is recorded in `schema_migrations`. A failed migration rolls back and stops
the boot.

- `npm run migrate`: apply the baseline and any pending migrations, then exit
- `npm run migrate:status`: list applied and pending migrations
- `npm run test:migrations`: runner tests (no database needed)
