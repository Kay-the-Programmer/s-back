# When to make the server bigger

Today everything (API, database, web proxy) runs on one Google Cloud **e2-micro**:
1 GB of memory and a steady allowance of about a quarter of one processor. It can
go faster for short bursts, which is why a quiet day looks fine.

**In short:** it should carry roughly 30 to 60 busy shops. Move to **e2-small** when
an alert below fires twice in a week, or at 25 busy shops, whichever comes first.
The move takes a few minutes and no data is copied.

## What the work costs

Measured on 2026-12-19 on a development PC, on a shop with 400 products and 400
sales. The last column assumes the e2-micro is half as fast, which is a guess.

| Work | Server | Database | On the e2-micro (estimate) |
|---|---|---|---|
| Ringing up a sale | 8 ms | 16 ms | 50 ms |
| Opening the product list | 25 ms | 5 ms | 60 ms |
| Refreshing the Home figures (once a minute while open) | 16 ms | 104 ms | 240 ms |
| Checking for table orders (every 10 s, QR shops) | 2 ms | 4 ms | 12 ms |

A steady quarter of a processor is about 900,000 ms an hour. A busy shop with Home
open all day and QR ordering on uses around 27,000 ms an hour, so about 33 of them
fit. One that only sells uses nearer 8,000. **Selling is cheap; screens left open
are what cost.** These are estimates, not a load test of the live server.

## Signs it is time

Cloud Monitoring already emails the owner on each of these:

| Alert | What it means | What to do |
|---|---|---|
| Processor above 15% for an hour | The steady allowance is being used up; everything slows once it runs out | Next size |
| Less than 150 MB of memory free for 30 min | Close to the database being killed | Next size, today |
| More than 1 GB of swap for 30 min | Already short of memory, and slow | Next size, today |
| Disk above 80% | Old builds, uploads or a growing database | Prune old Docker images first, then enlarge the disk |
| The health check fails | Shops cannot reach the server | Look now |

The first one can also be a single runaway report. If it fires once and the next day
is normal, leave it.

## The steps up

| Size | Memory | Steady processor | Busy shops (estimate) |
|---|---|---|---|
| e2-micro (now) | 1 GB | 0.25 | 30 to 60 |
| **e2-small (next)** | 2 GB | 0.5 | 60 to 120 |
| e2-medium | 4 GB | 1 | 120 to 250 |
| Database on its own server | | | Beyond that |

Only the e2-micro is in the free tier. Check the current price of the next size in
the Google Cloud pricing calculator before moving.

Past e2-medium, do not keep buying bigger machines. Move the database to its own
server (Cloud SQL) first: it does most of the work, and it gets its own backups.

## How to move up

Do it outside trading hours. Shops are offline for 2 to 5 minutes. Both tills keep
selling without a connection and send their sales afterwards; the web till queues too.

1. Check last night's backup is in the bucket, and take a disk snapshot.
2. In Google Cloud, Compute Engine, stop the server.
3. Edit it, choose the next machine type, save, and start it. The address stays the
   same because it is reserved.
4. Open `/api/health` and check it reports the database as up.
5. Ring up and refund one sale in a test shop.
6. On e2-small or larger, set `shared_buffers` to a quarter of the memory for
   Postgres. Leave `DB_POOL_MAX` at 15.

To go back, do the same with the old size. Nothing is converted.

## Free room before paying

- Migration `0008_fresh_statistics` stops a new shop's figures costing up to ten
  times what they should. Ship it before judging the numbers above.
- Build images on a PC with `deploy/deploy.ps1`, never on the server. A build there
  once made the API time out for several minutes.
- If Home becomes the main cost, refresh it every two minutes instead of one. That
  alone nearly halves a busy shop's use.
